import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../observability/metrics.js", () => ({
  recordAuthSecurityEvent: vi.fn(),
}));

vi.mock("../utils/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logAudit: vi.fn(),
}));

vi.mock("../db/refreshTokenDb.js", () => ({
  createRefreshToken: vi.fn(() => Promise.resolve()),
  findRefreshToken: vi.fn(() => Promise.resolve(null)),
  findRefreshTokenById: vi.fn(() => Promise.resolve(null)),
  deleteRefreshTokenById: vi.fn(() => Promise.resolve(true)),
  deleteAllRefreshTokensForUser: vi.fn(() => Promise.resolve(0)),
  generateRefreshTokenId: vi.fn(() => "mock-jti"),
  touchRefreshToken: vi.fn(() => Promise.resolve()),
  // refresh-token family rotation (#1406)
  generateRefreshTokenFamilyId: vi.fn(() => 'mock-family'),
  createRefreshTokenFamily: vi.fn(() => Promise.resolve()),
  getRefreshTokenFamily: vi.fn(() => Promise.resolve(null)),
  advanceRefreshTokenFamily: vi.fn(() => Promise.resolve()),
  recordRotatedRefreshToken: vi.fn(() => Promise.resolve()),
  findRotatedRefreshToken: vi.fn(() => Promise.resolve(null)),
  revokeRefreshTokenFamily: vi.fn(() => Promise.resolve(0)),
  pruneExpiredRotations: vi.fn(() => Promise.resolve(0)),
}));

vi.mock("../services/tokenRevocation.js", () => ({
  tokenRevocationService: {
    init: vi.fn(() => Promise.resolve()),
    addRevokedToken: vi.fn(() => Promise.resolve()),
    isRevoked: vi.fn(() => Promise.resolve(false)),
    revokeAllForUser: vi.fn(() => Promise.resolve()),
    isUserRevoked: vi.fn(() => Promise.resolve(false)),
    deinit: vi.fn(() => Promise.resolve()),
    _resetForTest: vi.fn(),
  },
}));

describe("authService – JWT secret enforcement", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("getAuthConfig", () => {
    const address = "GADDRESS123";

    it("returns enabled=false when JWT_SECRET is not set", async () => {
      vi.stubEnv("JWT_SECRET", "");
      const { getAuthConfig } = await import("../services/authService.js");
      expect(getAuthConfig().enabled).toBe(false);
    });

    it("returns enabled=false when JWT_SECRET is shorter than 32 characters", async () => {
      vi.stubEnv("JWT_SECRET", "too-short");
      const { getAuthConfig } = await import("../services/authService.js");
      expect(getAuthConfig().enabled).toBe(false);
    });

    it("returns enabled=false when JWT_SECRET is exactly 31 characters", async () => {
      vi.stubEnv("JWT_SECRET", "a".repeat(31));
      const { getAuthConfig } = await import("../services/authService.js");
      expect(getAuthConfig().enabled).toBe(false);
    });

    it("returns enabled=true when JWT_SECRET is exactly 32 characters", async () => {
      vi.stubEnv("JWT_SECRET", "a".repeat(32));
      const { getAuthConfig } = await import("../services/authService.js");
      expect(getAuthConfig().enabled).toBe(true);
    });

    it("returns enabled=true when JWT_SECRET is longer than 32 characters", async () => {
      vi.stubEnv("JWT_SECRET", "a".repeat(64));
      const { getAuthConfig } = await import("../services/authService.js");
      expect(getAuthConfig().enabled).toBe(true);
    });

    it("records rotated outcome with redacted correlationId and family diagnostics", async () => {
      const { refreshTokens, getRecentAuthAuditEvents } = await import("../services/authService.js");
      const { findRefreshToken, deleteRefreshTokenById, createRefreshToken } =
        await import("../db/refreshTokenDb.js");

      const oldRefreshToken = jwt.sign(
        { sub: address, type: "refresh", jti: "rotate-cid-jti", exp: Math.floor(Date.now() / 1000) + 604800 },
        "e".repeat(32),
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "rotate-cid-jti",
        user_address: address,
        token_hash: "rotate-hash",
        expires_at: new Date(Date.now() + 604800000),
        created_at: new Date(),
        family_id: "fam-1",
        generation: 0,
      });
      vi.mocked(deleteRefreshTokenById).mockResolvedValueOnce(true);
      vi.mocked(createRefreshToken).mockResolvedValue();

      const result = await refreshTokens(oldRefreshToken, `Bearer ${oldRefreshToken}`);

      expect(result).not.toBeNull();
      const events = getRecentAuthAuditEvents(1);
      expect(events[0].action).toBe("refresh");
      expect(events[0].userAddress).toBe(address);
      expect(events[0].details).toMatchObject({
        outcome: "rotated",
        familyId: "fam-1",
        generation: 1,
      });
      expect(String(events[0].details?.correlationId)).toMatch(/^cid:redacted:/);
      expect(String(events[0].details?.correlationId)).not.toContain(oldRefreshToken);
    });

    it("records replay_detected outcome with redacted correlationId on rotated token reuse", async () => {
      const { refreshTokens, getRecentAuthAuditEvents } = await import("../services/authService.js");
      const { findRotatedRefreshToken, getRefreshTokenFamily, revokeRefreshTokenFamily } =
        await import("../db/refreshTokenDb.js");

      const replayedToken = jwt.sign(
        { sub: address, type: "refresh", jti: "replayed-jti" },
        "e".repeat(32),
      );

      vi.mocked(findRotatedRefreshToken).mockResolvedValueOnce({
        token_hash: "rotated-hash",
        family_id: "fam-replay",
        generation: 2,
        rotated_at: new Date(),
      });
      vi.mocked(getRefreshTokenFamily).mockResolvedValueOnce({
        id: "fam-replay",
        user_address: address,
        current_generation: 2,
        revoked: false,
        revoked_reason: null,
      });
      vi.mocked(revokeRefreshTokenFamily).mockResolvedValueOnce(1);

      const result = await refreshTokens(replayedToken, "req-corr-9988776655443322");

      expect(result).toBeNull();
      const events = getRecentAuthAuditEvents(1);
      expect(events[0].action).toBe("revocation");
      expect(events[0].userAddress).toBe(address);
      expect(events[0].details).toMatchObject({
        outcome: "replay_detected",
        reason: "reused_rotated_token",
        familyId: "fam-replay",
        replayedGeneration: 2,
      });
      expect(String(events[0].details?.correlationId)).not.toContain("replayedToken");
    });

    it("records rejected outcome with redacted correlationId on expired token", async () => {
      const { refreshTokens, getRecentAuthAuditEvents } = await import("../services/authService.js");
      const { findRefreshToken, deleteRefreshTokenById } = await import("../db/refreshTokenDb.js");

      const expiredToken = jwt.sign(
        { sub: address, type: "refresh", jti: "exp-cid-jti" },
        "e".repeat(32),
        { expiresIn: -1 },
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "exp-cid-jti",
        user_address: address,
        token_hash: "exp-hash",
        expires_at: new Date(Date.now() - 1000),
        created_at: new Date(),
        family_id: "fam-exp",
        generation: 1,
      });
      vi.mocked(deleteRefreshTokenById).mockResolvedValueOnce(true);

      const result = await refreshTokens(expiredToken, "cid-short");

      expect(result).toBeNull();
      const events = getRecentAuthAuditEvents(1);
      expect(events[0].action).toBe("revocation");
      expect(events[0].details).toMatchObject({
        outcome: "rejected",
        correlationId: "cid-short",
        reason: "jwt_verification_failed",
        familyId: "fam-exp",
      });
    });

    it("exposes correct default expiry values", async () => {
      vi.stubEnv("JWT_SECRET", "a".repeat(32));
      const { getAuthConfig } = await import("../services/authService.js");
      const cfg = getAuthConfig();
      expect(cfg.accessExpirySec).toBe(900);
      expect(cfg.refreshExpirySec).toBe(604800);
    });
  });

  describe("generateAccessToken", () => {
    it("throws when JWT_SECRET is not set", async () => {
      vi.stubEnv("JWT_SECRET", "");
      const { generateAccessToken } =
        await import("../services/authService.js");
      expect(() => generateAccessToken("GTEST")).toThrow(
        /JWT_SECRET must be set/,
      );
    });

    it("throws when JWT_SECRET is too short", async () => {
      vi.stubEnv("JWT_SECRET", "weak");
      const { generateAccessToken } =
        await import("../services/authService.js");
      expect(() => generateAccessToken("GTEST")).toThrow(
        /JWT_SECRET must be set/,
      );
    });

    it("returns a signed JWT string when secret meets the minimum length", async () => {
      vi.stubEnv("JWT_SECRET", "a".repeat(32));
      const { generateAccessToken } =
        await import("../services/authService.js");
      const token = generateAccessToken("GTEST123");
      expect(typeof token).toBe("string");
      const parts = token.split(".");
      expect(parts).toHaveLength(3);
    });

    it("embeds the correct address and type in the token payload", async () => {
      const secret = "b".repeat(32);
      vi.stubEnv("JWT_SECRET", secret);
      const { generateAccessToken } =
        await import("../services/authService.js");
      const token = generateAccessToken("GADDRESS");
      const decoded = jwt.decode(token) as Record<string, unknown>;
      expect(decoded.sub).toBe("GADDRESS");
      expect(decoded.type).toBe("access");
    });
  });

  describe("verifyAccessToken", () => {
    it("throws when JWT_SECRET is not set", async () => {
      vi.stubEnv("JWT_SECRET", "");
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(() => verifyAccessToken("any.token.here")).toThrow(
        /JWT_SECRET must be set/,
      );
    });

    it("throws when JWT_SECRET is too short", async () => {
      vi.stubEnv("JWT_SECRET", "short");
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(() => verifyAccessToken("any.token.here")).toThrow(
        /JWT_SECRET must be set/,
      );
    });

    it("returns null for a malformed token", async () => {
      vi.stubEnv("JWT_SECRET", "c".repeat(32));
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(verifyAccessToken("not.a.valid.jwt")).toBeNull();
    });

    it("returns null for a token signed with a different secret", async () => {
      vi.stubEnv("JWT_SECRET", "d".repeat(32));
      const other = jwt.sign({ sub: "GTEST", type: "access" }, "e".repeat(32));
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(verifyAccessToken(other)).toBeNull();
    });

    it("returns null for a refresh token passed to verifyAccessToken", async () => {
      const secret = "f".repeat(32);
      vi.stubEnv("JWT_SECRET", secret);
      const token = jwt.sign({ sub: "GTEST", type: "refresh" }, secret);
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(verifyAccessToken(token)).toBeNull();
    });

    it("returns the payload for a valid access token", async () => {
      const secret = "g".repeat(32);
      vi.stubEnv("JWT_SECRET", secret);
      const { generateAccessToken, verifyAccessToken } =
        await import("../services/authService.js");
      const token = generateAccessToken("GVALID");
      const payload = verifyAccessToken(token);
      expect(payload).not.toBeNull();
      expect(payload?.sub).toBe("GVALID");
      expect(payload?.type).toBe("access");
    });

    it("returns null for an expired token", async () => {
      const secret = "h".repeat(32);
      vi.stubEnv("JWT_SECRET", secret);
      const expired = jwt.sign({ sub: "GTEST", type: "access" }, secret, {
        expiresIn: -1,
      });
      const { verifyAccessToken } = await import("../services/authService.js");
      expect(verifyAccessToken(expired)).toBeNull();
    });
  });

  describe("refreshTokens (rotation)", () => {
    const secret = "a".repeat(32);
    const address = "GADDRESS123";

    beforeEach(() => {
      vi.stubEnv("JWT_SECRET", secret);
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.clearAllMocks();
    });

    it("returns new tokens and rotates (deletes old) on valid refresh", async () => {
      const { refreshTokens } = await import("../services/authService.js");
      const { findRefreshToken, deleteRefreshTokenById, createRefreshToken } =
        await import("../db/refreshTokenDb.js");

      const oldRefreshId = "old-jti";
      const oldRefreshToken = jwt.sign(
        { sub: address, type: "refresh", jti: oldRefreshId },
        secret,
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: oldRefreshId,
        user_address: address,
        token_hash: "old-hash",
        expires_at: new Date(Date.now() + 10000),
        created_at: new Date(),
      });

      const result = await refreshTokens(oldRefreshToken);

      expect(result).not.toBeNull();
      expect(result?.accessToken).toBeDefined();
      expect(result?.refreshToken).toBeDefined();
      expect(result?.refreshToken).not.toBe(oldRefreshToken);

      // Verify rotation: old token deleted, new one created
      expect(deleteRefreshTokenById).toHaveBeenCalledWith(oldRefreshId);
      expect(createRefreshToken).toHaveBeenCalled();
    });

    it("rejects and deletes token if JWT verification fails (e.g. expired)", async () => {
      const { refreshTokens } = await import("../services/authService.js");
      const { findRefreshToken, deleteRefreshTokenById } = await import(
        "../db/refreshTokenDb.js"
      );

      const expiredToken = jwt.sign(
        { sub: address, type: "refresh", jti: "expired-jti" },
        secret,
        { expiresIn: -1 },
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "expired-jti",
        user_address: address,
        token_hash: "hash",
        expires_at: new Date(Date.now() - 1000), // DB also thinks it's expired
        created_at: new Date(),
      });

      const result = await refreshTokens(expiredToken);
      expect(result).toBeNull();
      // Should delete the expired token from DB
      expect(deleteRefreshTokenById).toHaveBeenCalledWith("expired-jti");
    });

    it("rejects if token type is not refresh", async () => {
      const { refreshTokens } = await import("../services/authService.js");
      const { findRefreshToken } = await import("../db/refreshTokenDb.js");

      const accessToken = jwt.sign(
        { sub: address, type: "access", jti: "not-a-refresh-token" },
        secret,
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "id",
        user_address: address,
        token_hash: "hash",
        expires_at: new Date(Date.now() + 10000),
        created_at: new Date(),
      });

      const result = await refreshTokens(accessToken);
      expect(result).toBeNull();
    });

    it("prevents reuse by failing if token is not in database", async () => {
      const { refreshTokens } = await import("../services/authService.js");
      const { findRefreshToken } = await import("../db/refreshTokenDb.js");

      vi.mocked(findRefreshToken).mockResolvedValueOnce(null);

      const result = await refreshTokens("some-already-used-token");
      expect(result).toBeNull();
    });
  });

  describe("logout functionality", () => {
    const address = "GADDRESS123";

    beforeEach(() => {
      vi.stubEnv("JWT_SECRET", "a".repeat(32));
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    it("invalidates a single session by refresh token", async () => {
      const { logout } = await import("../services/authService.js");
      const { findRefreshToken, deleteRefreshTokenById } = await import(
        "../db/refreshTokenDb.js"
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "target-id",
      } as any);

      const success = await logout("token-to-invalidate", undefined);
      expect(success).toBe(true);
      expect(deleteRefreshTokenById).toHaveBeenCalledWith("target-id");
    });

    it("invalidates all sessions for a user address", async () => {
      const { logout } = await import("../services/authService.js");
      const { deleteAllRefreshTokensForUser } = await import(
        "../db/refreshTokenDb.js"
      );

      vi.mocked(deleteAllRefreshTokensForUser).mockResolvedValueOnce(3);

      const success = await logout(undefined, address);
      expect(success).toBe(true);
      expect(deleteAllRefreshTokensForUser).toHaveBeenCalledWith(address);
    });

    it("returns false if nothing to invalidate", async () => {
      const { logout } = await import("../services/authService.js");
      const { findRefreshToken, deleteAllRefreshTokensForUser } = await import(
        "../db/refreshTokenDb.js"
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce(null);
      vi.mocked(deleteAllRefreshTokensForUser).mockResolvedValueOnce(0);

      const success = await logout("not-found", "G-NO-TOKENS");
      expect(success).toBe(false);
    });
  });

  describe("auth audit event recording", () => {
    const address = "GADDRESS123";

    beforeEach(() => {
      vi.stubEnv("JWT_SECRET", "a".repeat(32));
      vi.clearAllMocks();
    });

    it("records a login event when new tokens are issued", async () => {
      const { issueTokens, getRecentAuthAuditEvents } = await import(
        "../services/authService.js"
      );
      const { createRefreshToken } = await import("../db/refreshTokenDb.js");

      vi.mocked(createRefreshToken).mockResolvedValueOnce();

      await issueTokens(address);

      const events = getRecentAuthAuditEvents();
      expect(events).toHaveLength(1);
      expect(events[0].action).toBe("login");
      expect(events[0].userAddress).toBe(address);
      expect(events[0].sessionId).toBeDefined();
      expect(events[0].timestamp).toBeTruthy();
    });

    it("records a refresh event when tokens are rotated", async () => {
      const {
        refreshTokens,
        issueTokens,
        getRecentAuthAuditEvents,
      } = await import("../services/authService.js");
      const {
        createRefreshToken,
        findRefreshToken,
        deleteRefreshTokenById,
      } = await import("../db/refreshTokenDb.js");

      vi.mocked(createRefreshToken).mockResolvedValue();
      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "old-session",
        user_address: address,
        token_hash: "old-hash",
        expires_at: new Date(Date.now() + 10000),
        created_at: new Date(),
      });
      vi.mocked(deleteRefreshTokenById).mockResolvedValueOnce(true);

      const refreshToken = jwt.sign(
        { sub: address, type: "refresh", jti: "old-session" },
        process.env.JWT_SECRET!
      );

      await refreshTokens(refreshToken);

      const events = getRecentAuthAuditEvents();
      expect(events[0].action).toBe("refresh");
      expect(events[0].userAddress).toBe(address);
      expect(events[0].previousSessionId).toBe("old-session");
    });

    it("records a revocation event on single-session logout", async () => {
      const { logout, getRecentAuthAuditEvents } = await import(
        "../services/authService.js"
      );
      const { findRefreshToken, deleteRefreshTokenById } = await import(
        "../db/refreshTokenDb.js"
      );

      vi.mocked(findRefreshToken).mockResolvedValueOnce({
        id: "revoked-session",
        user_address: address,
      } as any);
      vi.mocked(deleteRefreshTokenById).mockResolvedValueOnce(true);

      const success = await logout("some-refresh-token", undefined);
      expect(success).toBe(true);

      const events = getRecentAuthAuditEvents();
      expect(events[0].action).toBe("revocation");
      expect(events[0].userAddress).toBe(address);
      expect(events[0].sessionId).toBe("revoked-session");
      expect(events[0].details).toMatchObject({ reason: "single_session" });
    });
  });
});

describe("validateStartupConfigOrThrow – JWT_SECRET validation", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "development",
    PORT: "3001",
    STELLAR_NETWORK: "testnet",
    STELLAR_HORIZON_URL: "https://horizon-testnet.stellar.org",
    STELLAR_CONTRACT_ADDRESS:
      "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    DEMO_MODE: "true",
    ALLOW_DEMO_BALANCE_FALLBACK: "true",
  };

  it("does not throw and sets jwtAuthEnabled=false when JWT_SECRET is absent", async () => {
    const { validateStartupConfigOrThrow } =
      await import("../config/startupConfig.js");
    const cfg = validateStartupConfigOrThrow({ ...baseEnv });
    expect(cfg.jwtAuthEnabled).toBe(false);
  });

  it("throws at startup when JWT_SECRET is set but shorter than 32 characters", async () => {
    const { validateStartupConfigOrThrow } =
      await import("../config/startupConfig.js");
    expect(() =>
      validateStartupConfigOrThrow({ ...baseEnv, JWT_SECRET: "tooshort" }),
    ).toThrow(/JWT_SECRET is set but only/);
  });

  it("sets jwtAuthEnabled=true when JWT_SECRET is exactly 32 characters", async () => {
    const { validateStartupConfigOrThrow } =
      await import("../config/startupConfig.js");
    const cfg = validateStartupConfigOrThrow({
      ...baseEnv,
      JWT_SECRET: "z".repeat(32),
    });
    expect(cfg.jwtAuthEnabled).toBe(true);
  });

  it("sets jwtAuthEnabled=true when JWT_SECRET is a long hex string", async () => {
    const { validateStartupConfigOrThrow } =
      await import("../config/startupConfig.js");
    const secret =
      "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    const cfg = validateStartupConfigOrThrow({
      ...baseEnv,
      JWT_SECRET: secret,
    });
    expect(cfg.jwtAuthEnabled).toBe(true);
  });

  it("includes jwtAuthEnabled in buildStartupSummary output", async () => {
    const { validateStartupConfigOrThrow, buildStartupSummary } =
      await import("../config/startupConfig.js");
    const cfg = validateStartupConfigOrThrow({
      ...baseEnv,
      JWT_SECRET: "x".repeat(32),
    });
    const summary = buildStartupSummary(cfg);
    expect(summary).toHaveProperty("jwtAuthEnabled", true);
  });
});

describe("authService – refresh token rotation with Redis revocation", () => {
  const secret = "a".repeat(32);
  const address = "GADDRESS123";

  beforeEach(() => {
    vi.stubEnv("JWT_SECRET", secret);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds rotated token hash to revocation list on refresh", async () => {
    const { refreshTokens } = await import("../services/authService.js");
    const { findRefreshToken, deleteRefreshTokenById, createRefreshToken } =
      await import("../db/refreshTokenDb.js");
    const { tokenRevocationService } = await import("../services/tokenRevocation.js");
    const addSpy = vi.spyOn(tokenRevocationService, "addRevokedToken").mockResolvedValue();

    const oldRefreshToken = jwt.sign(
      { sub: address, type: "refresh", jti: "rotate-jti", exp: Math.floor(Date.now() / 1000) + 604800 },
      secret,
    );

    vi.mocked(findRefreshToken).mockResolvedValueOnce({
      id: "rotate-jti",
      user_address: address,
      token_hash: "rotate-hash",
      expires_at: new Date(Date.now() + 604800000),
      created_at: new Date(),
    });
    vi.mocked(deleteRefreshTokenById).mockResolvedValueOnce(true);
    vi.mocked(createRefreshToken).mockResolvedValue();

    const result = await refreshTokens(oldRefreshToken);

    expect(result).not.toBeNull();
    expect(addSpy).toHaveBeenCalled();
    const [tokenHash] = addSpy.mock.calls[0];
    expect(typeof tokenHash).toBe("string");
    expect(tokenHash.length).toBe(64);
  });

  it("rejects reused rotated token and revokes all sessions", async () => {
    const { refreshTokens } = await import("../services/authService.js");
    const { findRefreshToken, deleteAllRefreshTokensForUser } =
      await import("../db/refreshTokenDb.js");
    const { tokenRevocationService } = await import("../services/tokenRevocation.js");

    vi.spyOn(tokenRevocationService, "isRevoked").mockResolvedValue(true);
    const revokeAllSpy = vi.spyOn(tokenRevocationService, "revokeAllForUser").mockResolvedValue();
    vi.mocked(findRefreshToken).mockResolvedValueOnce(null);
    vi.mocked(deleteAllRefreshTokensForUser).mockResolvedValueOnce(5);

    const reusedToken = jwt.sign(
      { sub: address, type: "refresh", jti: "reused-jti" },
      secret,
    );

    const result = await refreshTokens(reusedToken);

    expect(result).toBeNull();
    expect(revokeAllSpy).toHaveBeenCalledWith(address);
    expect(deleteAllRefreshTokensForUser).toHaveBeenCalledWith(address);
  });

  it("returns null for non-revoked token not in DB", async () => {
    const { refreshTokens } = await import("../services/authService.js");
    const { findRefreshToken } = await import("../db/refreshTokenDb.js");
    const { tokenRevocationService } = await import("../services/tokenRevocation.js");

    vi.spyOn(tokenRevocationService, "isRevoked").mockResolvedValue(false);
    vi.mocked(findRefreshToken).mockResolvedValueOnce(null);

    const result = await refreshTokens("some-random-token");
    expect(result).toBeNull();
  });

  it("respects access token expiry on verification", async () => {
    vi.stubEnv("JWT_ACCESS_EXPIRY_SEC", "900");

    const { generateAccessToken, verifyAccessToken } =
      await import("../services/authService.js");

    const token = generateAccessToken(address);

    vi.advanceTimersByTime(900 * 1000 + 1000);

    const result = verifyAccessToken(token);
    expect(result).toBeNull();
  });
});

describe("authService – suspicious login heuristics (Issue #423)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("verifyWalletSignature – expired/missing challenge", () => {
    it("returns false and records expired_challenge when no challenge exists", async () => {
      const { verifyWalletSignature } = await import("../services/authService.js");
      const { recordAuthSecurityEvent } = await import("../observability/metrics.js");
      const { logAudit } = await import("../utils/logger.js");

      const result = verifyWalletSignature("GNOCHALLENGE", "dummysig==");

      expect(result).toBe(false);
      expect(recordAuthSecurityEvent).toHaveBeenCalledWith("expired_challenge");
      expect(logAudit).toHaveBeenCalledWith("auth_expired_challenge", expect.objectContaining({ address: "GNOCHALLENGE" }));
    });

    it("returns false and records expired_challenge when challenge has passed TTL", async () => {
      vi.useFakeTimers();
      const { issueChallenge, verifyWalletSignature } = await import("../services/authService.js");
      const { recordAuthSecurityEvent } = await import("../observability/metrics.js");

      issueChallenge("GEXPIRED");
      vi.advanceTimersByTime(6 * 60 * 1000); // advance past 5-minute TTL

      const result = verifyWalletSignature("GEXPIRED", "dummysig==");

      expect(result).toBe(false);
      expect(recordAuthSecurityEvent).toHaveBeenCalledWith("expired_challenge");

      vi.useRealTimers();
    });
  });

  describe("verifyWalletSignature – failed signature tracking", () => {
    it("records failed_signature on bad signature", async () => {
      const { issueChallenge, verifyWalletSignature } = await import("../services/authService.js");
      const { recordAuthSecurityEvent } = await import("../observability/metrics.js");

      issueChallenge("GBADSIG");
      const result = verifyWalletSignature("GBADSIG", "bm90YXZhbGlkc2lnbmF0dXJl");

      expect(result).toBe(false);
      expect(recordAuthSecurityEvent).toHaveBeenCalledWith("failed_signature");
    });

    it("escalates to suspicious_login after threshold failures", async () => {
      const { issueChallenge, verifyWalletSignature } = await import("../services/authService.js");
      const { recordAuthSecurityEvent } = await import("../observability/metrics.js");
      const { logAudit } = await import("../utils/logger.js");
      const address = "GSUSPICIOUS";

      for (let i = 0; i < 5; i++) {
        issueChallenge(address);
        verifyWalletSignature(address, "bm90YXZhbGlkc2lnbmF0dXJl");
      }

      expect(recordAuthSecurityEvent).toHaveBeenCalledWith("suspicious_login");
      expect(logAudit).toHaveBeenCalledWith("suspicious_login_detected", expect.objectContaining({ address }));
    });

    it("getFailedSigAttempts returns 0 for unknown address", async () => {
      const { getFailedSigAttempts } = await import("../services/authService.js");
      expect(getFailedSigAttempts("GUNKNOWN")).toBe(0);
    });

    it("getFailedSigAttempts increments with failed verifications", async () => {
      const { issueChallenge, verifyWalletSignature, getFailedSigAttempts } =
        await import("../services/authService.js");
      const address = "GCOUNTER";

      issueChallenge(address);
      verifyWalletSignature(address, "bm90YXZhbGlkc2lnbmF0dXJl");

      expect(getFailedSigAttempts(address)).toBe(1);
    });

    it("resets failed attempt count after window expires", async () => {
      vi.useFakeTimers();
      const { issueChallenge, verifyWalletSignature, getFailedSigAttempts } =
        await import("../services/authService.js");
      const address = "GWINDOW";

      issueChallenge(address);
      verifyWalletSignature(address, "bm90YXZhbGlkc2lnbmF0dXJl");
      expect(getFailedSigAttempts(address)).toBe(1);

      vi.advanceTimersByTime(11 * 60 * 1000); // past 10-minute window
      expect(getFailedSigAttempts(address)).toBe(0);

      vi.useRealTimers();
    });
  });
});
