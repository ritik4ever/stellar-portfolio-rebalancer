import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import {
  findRefreshToken, deleteRefreshTokenById, deleteAllRefreshTokensForUser,
  generateRefreshTokenFamilyId, getRefreshTokenFamily, revokeRefreshTokenFamily,
  createRefreshTokenFamily, recordRotatedRefreshToken, findRotatedRefreshToken,
} from '../db/refreshTokenDb.js';
import { logger } from '../utils/logger.js';
import { recordAuthSecurityEvent } from '../observability/metrics.js';
import { tokenRevocationService } from './tokenRevocation.js';
import { getAuthConfig, getJwtSecret, issueTokens, recordAuthAuditEvent } from './tokenService.js';
import type { TokenPayload, AuthTokens } from './tokenService.js';
import type { RefreshTokenMetadata } from '../types/index.js';

export type RefreshTokenRotationOutcome =
  | {
      status: 'rotated';
      tokens: AuthTokens;
      familyId: string;
      generation: number;
      userAddress: string;
    }
  | {
      status: 'reused';
      code: 'REFRESH_TOKEN_REUSED';
      familyId?: string;
      userAddress: string;
      familyRevoked: true;
    }
  | {
      status: 'revoked';
      code: 'REFRESH_TOKEN_FAMILY_REVOKED';
      familyId: string;
      userAddress: string;
    }
  | {
      status: 'invalid';
      code: 'INVALID_REFRESH_TOKEN';
    };

/**
 * Per-token-hash serialization queue so two concurrent refresh requests
 * presenting the same token never both mint new tokens. The first completes
 * the rotation; the second observes the rotated-out record and revokes the
 * family cleanly.
 */
const inFlightRefreshes = new Map<string, Promise<unknown>>();

async function serializeRefreshByTokenHash<T>(
  tokenHash: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = inFlightRefreshes.get(tokenHash) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  inFlightRefreshes.set(tokenHash, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (inFlightRefreshes.get(tokenHash) === tail) {
      inFlightRefreshes.delete(tokenHash);
    }
  }
}

/**
 * Single-use refresh token rotation (#1406) with a stable boundary outcome.
 *
 * A successful refresh retires the presented token — it is recorded in the
 * rotated-out index and deleted — and issues the next generation inside the same
 * family. Presenting an already-rotated token (sequentially or concurrently) is
 * treated as a compromise signal: the entire family is revoked, logging every
 * sibling session out, while other families (the user's other devices) are left
 * alone.
 */
export async function rotateRefreshToken(
  refreshToken: string,
): Promise<RefreshTokenRotationOutcome> {
  const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

  return serializeRefreshByTokenHash(tokenHash, async () => {
    const row = await findRefreshToken(refreshToken);
    if (!row) {
      return handleRefreshTokenReuse(refreshToken, tokenHash);
    }

    // A live token whose family was already revoked must not be honoured.
    if (row.family_id) {
      const family = await getRefreshTokenFamily(row.family_id);
      if (family?.revoked) {
        await deleteRefreshTokenById(row.id).catch(() => {});
        logger.warn('Refresh attempted with a token from a revoked family', {
          userAddress: row.user_address,
          familyId: row.family_id,
        });
        return {
          status: 'revoked',
          code: 'REFRESH_TOKEN_FAMILY_REVOKED',
          familyId: row.family_id,
          userAddress: row.user_address,
        };
      }
    }

    const secret = getJwtSecret();
    let remainingTtlSec = getAuthConfig().refreshExpirySec;
    try {
      const decoded = jwt.verify(refreshToken, secret) as TokenPayload & {
        jti?: string;
      };
      if (decoded.type !== 'refresh') {
        return { status: 'invalid', code: 'INVALID_REFRESH_TOKEN' };
      }
      if (decoded.exp) {
        remainingTtlSec = Math.max(0, decoded.exp - Math.floor(Date.now() / 1000));
      }
    } catch {
      await deleteRefreshTokenById(row.id).catch(() => {});
      return { status: 'invalid', code: 'INVALID_REFRESH_TOKEN' };
    }

    const familyId = row.family_id ?? generateRefreshTokenFamilyId();
    const generation = (row.generation ?? 0) + 1;

    // Tokens minted before this feature have no family; adopt them into one so the
    // very next rotation is protected.
    if (!row.family_id) {
      await createRefreshTokenFamily(familyId, row.user_address);
    }

    await tokenRevocationService.addRevokedToken(tokenHash, remainingTtlSec);
    await recordRotatedRefreshToken(refreshToken, familyId, row.generation ?? 0, row.expires_at);
    await deleteRefreshTokenById(row.id);

    const metadata: RefreshTokenMetadata = {
      ...(row.metadata || {}),
      lastUsedAt: new Date().toISOString(),
    };
    const result = await issueTokens(row.user_address, metadata, { familyId, generation });

    recordAuthAuditEvent({
      action: "refresh",
      userAddress: row.user_address,
      timestamp: new Date().toISOString(),
      sessionId: undefined,
      previousSessionId: row.id,
      details: { familyId, generation },
    });

    return {
      status: 'rotated',
      tokens: result,
      familyId,
      generation,
      userAddress: row.user_address,
    };
  });
}

export async function refreshTokens(
  refreshToken: string,
): Promise<AuthTokens | null> {
  const outcome = await rotateRefreshToken(refreshToken);
  return outcome.status === 'rotated' ? outcome.tokens : null;
}

/**
 * Reuse detection. The rotated-out index is authoritative and works without
 * Redis; the revocation service is still consulted so tokens revoked by other
 * paths (logout-all) keep their previous behaviour.
 */
async function handleRefreshTokenReuse(
  refreshToken: string,
  tokenHash: string,
): Promise<RefreshTokenRotationOutcome> {
  const rotated = await findRotatedRefreshToken(refreshToken);

  if (rotated) {
    const family = await getRefreshTokenFamily(rotated.family_id);
    const userAddress = family?.user_address ?? verifyRefreshSubject(refreshToken) ?? 'unknown';
    const revokedCount = await revokeRefreshTokenFamily(rotated.family_id, 'reused_rotated_token');

    recordAuthAuditEvent({
      action: 'revocation',
      userAddress,
      timestamp: new Date().toISOString(),
      count: revokedCount,
      details: {
        reason: 'reused_rotated_token',
        familyId: rotated.family_id,
        replayedGeneration: rotated.generation,
      },
    });
    recordAuthSecurityEvent('suspicious_login');
    logger.warn('Reused rotated refresh token detected — token family revoked', {
      userAddress,
      familyId: rotated.family_id,
      replayedGeneration: rotated.generation,
      sessionsRevoked: revokedCount,
    });
    return {
      status: 'reused',
      code: 'REFRESH_TOKEN_REUSED',
      familyId: rotated.family_id,
      userAddress,
      familyRevoked: true,
    };
  }

  // No rotation record — fall back to the revocation list (e.g. logout-all).
  const revoked = await tokenRevocationService.isRevoked(tokenHash);
  if (!revoked) return { status: 'invalid', code: 'INVALID_REFRESH_TOKEN' };

  // Verify signature before trusting the subject claim so forged or malformed
  // tokens cannot trigger revocation of another account's sessions.
  const userAddress = verifyRefreshSubject(refreshToken);
  if (!userAddress) {
    logger.warn('Revoked refresh token failed signature verification — ignoring subject');
    return { status: 'invalid', code: 'INVALID_REFRESH_TOKEN' };
  }

  await deleteAllRefreshTokensForUser(userAddress);
  await tokenRevocationService.revokeAllForUser(userAddress);
  recordAuthAuditEvent({
    action: 'revocation',
    userAddress,
    timestamp: new Date().toISOString(),
    details: { reason: 'reused_revoked_token' },
  });
  logger.warn('Reused revoked refresh token detected — all sessions revoked', { userAddress });
  return {
    status: 'reused',
    code: 'REFRESH_TOKEN_REUSED',
    userAddress,
    familyRevoked: true,
  };
}

function verifyRefreshSubject(token: string): string | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret(), {
      ignoreExpiration: true,
    }) as (TokenPayload & { sub?: string }) | null;
    if (!decoded || decoded.type !== 'refresh' || !decoded.sub) {
      return null;
    }
    return decoded.sub;
  } catch {
    return null;
  }
}
