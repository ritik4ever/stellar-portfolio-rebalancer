import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "node:http";
import jwt from "jsonwebtoken";

const CURRENT_SECRET = "c".repeat(32);

vi.mock("../utils/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logAudit: vi.fn(),
}));

import { initRobustWebSocket } from "../services/websocket.service.js";
import { tokenRevocationService } from "../services/tokenRevocation.js";

async function createTestServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  initRobustWebSocket(wss);

  return new Promise((resolve) => {
    server.listen(0, () => {
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((res) => {
            wss.clients.forEach((c) => c.terminate());
            wss.close(() => server.close(() => res()));
          }),
      });
    });
  });
}

function createValidToken(sub = "GVALIDUSER123", expiresIn = "15m"): string {
  return jwt.sign({ sub, type: "access" }, CURRENT_SECRET, { expiresIn });
}

function waitForMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Message timeout")), 3000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()));
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Close timeout")), 3000);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("WebSocket revocation propagation", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_ENABLED", "true");
    vi.stubEnv("JWT_SECRET", CURRENT_SECRET);
    tokenRevocationService._resetForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    tokenRevocationService._resetForTest();
  });

  it("rejects a websocket handshake for a revoked user session", async () => {
    const server = await createTestServer();
    try {
      await tokenRevocationService.revokeAllForUser("GVALIDUSER123");
      const token = createValidToken();
      const ws = new WebSocket(`ws://localhost:${server.port}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      const closed = await waitForClose(ws);
      expect(closed.code).toBe(1008);
      expect(closed.reason).toContain("Token revoked");
    } finally {
      await server.close();
    }
  });

  it("closes an active websocket session when the token is revoked", async () => {
    const server = await createTestServer();
    try {
      const token = createValidToken("GUSERACTIVE", "15m");
      const ws = new WebSocket(`ws://localhost:${server.port}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      const greeting = await waitForMessage(ws);
      expect(greeting.type).toBe("CONNECTION_ACK");

      await tokenRevocationService.revokeAllForUser("GUSERACTIVE");

      const closePromise = waitForClose(ws);
      ws.send(JSON.stringify({ version: "1.0.0", type: "PING", timestamp: Date.now() }));
      const closed = await closePromise;

      expect(closed.code).toBe(1008);
      expect(closed.reason).toContain("Token revoked");
    } finally {
      await server.close();
    }
  });
});
