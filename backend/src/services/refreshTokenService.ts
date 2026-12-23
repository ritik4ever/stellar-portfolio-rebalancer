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

export type RefreshOutcome = 'rotated' | 'rejected' | 'replay_detected';

/**
 * Redact correlation IDs before logging or auditing so raw tokens, bearer
 * strings, or arbitrary high-entropy values are never emitted verbatim.
 */
export function redactCorrelationId(correlationId?: string): string {
  if (!correlationId) return 'cid:none';
  const trimmed = correlationId.trim();
  if (!trimmed) return 'cid:none';
  if (/^(bearer\s+|eyJ|s[A-Z0-9]{20,})/i.test(trimmed)) {
    const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
    return `cid:redacted:${digest}`;
  }
  const safe = trimmed.replace(/[^A-Za-z0-9._:-]/g, '_');
  if (safe.length <= 16) return safe;
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  return `${safe.slice(0, 8)}…${digest}`;
}

function recordRefreshOutcome(params: {
  outcome: RefreshOutcome;
  correlationId?: string;
  userAddress: string;
  familyId?: string | null;
  generation?: number;
  previousSessionId?: string;
  sessionsRevoked?: number;
  reason?: string;
}): void {
  const redactedCorrelationId = redactCorrelationId(params.correlationId);
  const familyId = params.familyId ?? 'unassigned';

  if (params.outcome === 'rotated') {
    recordAuthAuditEvent({
      action: 'refresh',
      userAddress: params.userAddress,
      timestamp: new Date().toISOString(),
      sessionId: undefined,
      previousSessionId: params.previousSessionId,
      details: {
        outcome: 'rotated',
        correlationId: redactedCorrelationId,
        familyId,
        generation: params.generation,
      },
    });
    logger.info('Refresh token rotated', {
      outcome: 'rotated',
      correlationId: redactedCorrelationId,
      account: params.userAddress,
      familyId,
      generation: params.generation,
    });
    return;
  }

  if (params.outcome === 'replay_detected') {
    recordAuthAuditEvent({
      action: 'revocation',
      userAddress: params.userAddress,
      timestamp: new Date().toISOString(),
      count: params.sessionsRevoked,
      details: {
        outcome: 'replay_detected',
        correlationId: redactedCorrelationId,
        reason: params.reason ?? 'reused_rotated_token',
        familyId,
        replayedGeneration: params.generation,
      },
    });
    logger.warn('Refresh token replay detected', {
      outcome: 'replay_detected',
      correlationId: redactedCorrelationId,
      account: params.userAddress,
      familyId,
      replayedGeneration: params.generation,
      sessionsRevoked: params.sessionsRevoked ?? 0,
      reason: params.reason ?? 'reused_rotated_token',
    });
    return;
  }

  recordAuthAuditEvent({
    action: 'revocation',
    userAddress: params.userAddress,
    timestamp: new Date().toISOString(),
    previousSessionId: params.previousSessionId,
    details: {
      outcome: 'rejected',
      correlationId: redactedCorrelationId,
      reason: params.reason ?? 'invalid_refresh_token',
      familyId,
      generation: params.generation,
    },
  });
  logger.warn('Refresh token rejected', {
    outcome: 'rejected',
    correlationId: redactedCorrelationId,
    account: params.userAddress,
    familyId,
    generation: params.generation,
    reason: params.reason ?? 'invalid_refresh_token',
  });
}

/**
 * Single-use refresh token rotation (#1406).
 *
 * A successful refresh retires the presented token — it is recorded in the
 * rotated-out index and deleted — and issues the next generation inside the same
 * family. Presenting an already-rotated token is treated as a compromise signal:
 * the entire family is revoked, logging every sibling session out, while other
 * families (the user's other devices) are left alone.
 */
export async function refreshTokens(
  refreshToken: string,
  correlationId?: string,
): Promise<AuthTokens | null> {
  const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

  const row = await findRefreshToken(refreshToken);
  if (!row) {
    await handleRefreshTokenReuse(refreshToken, tokenHash, correlationId);
    return null;
  }

  // A live token whose family was already revoked must not be honoured.
  if (row.family_id) {
    const family = await getRefreshTokenFamily(row.family_id);
    if (family?.revoked) {
      await deleteRefreshTokenById(row.id).catch(() => {});
      recordRefreshOutcome({
        outcome: 'rejected',
        correlationId,
        userAddress: row.user_address,
        familyId: row.family_id,
        generation: row.generation ?? 0,
        previousSessionId: row.id,
        reason: 'family_revoked',
      });
      return null;
    }
  }

  const secret = getJwtSecret();
  let remainingTtlSec = getAuthConfig().refreshExpirySec;
  try {
    const decoded = jwt.verify(refreshToken, secret) as TokenPayload & {
      jti?: string;
    };
    if (decoded.type !== 'refresh') {
      recordRefreshOutcome({
        outcome: 'rejected',
        correlationId,
        userAddress: row.user_address,
        familyId: row.family_id,
        generation: row.generation ?? 0,
        previousSessionId: row.id,
        reason: 'invalid_token_type',
      });
      return null;
    }
    if (decoded.exp) {
      remainingTtlSec = Math.max(0, decoded.exp - Math.floor(Date.now() / 1000));
    }
  } catch {
    await deleteRefreshTokenById(row.id).catch(() => {});
    recordRefreshOutcome({
      outcome: 'rejected',
      correlationId,
      userAddress: row.user_address,
      familyId: row.family_id,
      generation: row.generation ?? 0,
      previousSessionId: row.id,
      reason: 'jwt_verification_failed',
    });
    return null;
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

  recordRefreshOutcome({
    outcome: 'rotated',
    correlationId,
    userAddress: row.user_address,
    familyId,
    generation,
    previousSessionId: row.id,
  });

  return result;
}

/**
 * Reuse detection. The rotated-out index is authoritative and works without
 * Redis; the revocation service is still consulted so tokens revoked by other
 * paths (logout-all) keep their previous behaviour.
 */
async function handleRefreshTokenReuse(
  refreshToken: string,
  tokenHash: string,
  correlationId?: string,
): Promise<void> {
  const rotated = await findRotatedRefreshToken(refreshToken);

  if (rotated) {
    const family = await getRefreshTokenFamily(rotated.family_id);
    const userAddress = family?.user_address ?? decodeSubject(refreshToken);
    const revokedCount = await revokeRefreshTokenFamily(rotated.family_id, 'reused_rotated_token');

    recordAuthSecurityEvent('suspicious_login');
    recordRefreshOutcome({
      outcome: 'replay_detected',
      correlationId,
      userAddress,
      familyId: rotated.family_id,
      generation: rotated.generation,
      sessionsRevoked: revokedCount,
      reason: 'reused_rotated_token',
    });
    return;
  }

  // No rotation record — fall back to the revocation list (e.g. logout-all).
  const revoked = await tokenRevocationService.isRevoked(tokenHash);
  const userAddress = decodeSubject(refreshToken);

  if (!revoked) {
    recordRefreshOutcome({
      outcome: 'rejected',
      correlationId,
      userAddress,
      reason: 'token_not_found',
    });
    return;
  }

  await deleteAllRefreshTokensForUser(userAddress);
  await tokenRevocationService.revokeAllForUser(userAddress);
  recordRefreshOutcome({
    outcome: 'replay_detected',
    correlationId,
    userAddress,
    reason: 'reused_revoked_token',
  });
}

function decodeSubject(token: string): string {
  try {
    const decoded = jwt.decode(token) as (TokenPayload & { sub?: string }) | null;
    return decoded?.sub || 'unknown';
  } catch {
    return 'unknown';
  }
}
