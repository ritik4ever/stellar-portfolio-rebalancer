import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import {
  findRefreshToken, deleteRefreshTokenById, deleteAllRefreshTokensForUser,
  generateRefreshTokenFamilyId, getRefreshTokenFamily, revokeRefreshTokenFamily,
  createRefreshTokenFamily,
  claimRefreshTokenRotation, completeRefreshTokenRotation, findRotatedRefreshToken,
} from '../db/refreshTokenDb.js';
import type { RotatedTokenRow } from '../db/refreshTokenDb.js';
import { logger } from '../utils/logger.js';
import { recordAuthSecurityEvent } from '../observability/metrics.js';
import { tokenRevocationService } from './tokenRevocation.js';
import { getAuthConfig, getJwtSecret, issueTokens, recordAuthAuditEvent } from './tokenService.js';
import type { TokenPayload, AuthTokens } from './tokenService.js';
import type { RefreshTokenMetadata } from '../types/index.js';

/**
 * Single-use refresh token rotation (#1406) with recoverable rotation
 * (SPR-2026-377).
 *
 * A successful refresh retires the presented token and issues the next generation
 * inside the same family. Rotation is claimed atomically before the next
 * generation is written:
 *
 * - The winner of the claim rotates the token.
 * - A concurrent or replayed request sees `in_progress` and is told the outcome is
 *   not known yet, with a retry delay. Nothing is written and no family is revoked,
 *   so a client retry can never duplicate a committed rotation.
 * - A claim abandoned by a crashed request is taken over a bounded number of times,
 *   so the session recovers instead of being signed out.
 * - Only a rotation that provably finished is treated as a replay, which revokes
 *   the whole family and logs every sibling session out.
 */

/** Why a refresh attempt was refused. Always a definitive answer. */
export type RefreshRejectionReason =
  | 'invalid_token'
  | 'family_revoked'
  | 'reused_rotated_token'
  | 'reused_revoked_token';

/** Why the outcome of a refresh attempt is not known yet. */
export type RefreshUnknownReason =
  | 'rotation_in_progress'
  | 'rotation_attempts_exhausted';

export type RefreshRotationResult =
  | { status: 'rotated'; tokens: AuthTokens; recovered: boolean }
  | { status: 'rejected'; reason: RefreshRejectionReason }
  | { status: 'unknown'; reason: RefreshUnknownReason; retryAfterMs: number };

export interface RotationRecoveryConfig {
  /** How long a claim may stay in flight before another attempt may take it over. */
  claimTimeoutMs: number;
  /** Total rotation attempts allowed per token before the claim is given up. */
  maxAttempts: number;
  /** Bounded read retries for state lookups (transient database errors). */
  stateRetries: number;
  stateRetryDelayMs: number;
}

const DEFAULT_CLAIM_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_STATE_RETRIES = 2;
const DEFAULT_STATE_RETRY_DELAY_MS = 50;

function readPositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Recovery knobs, read from the environment on every call so they can be tuned. */
export function getRotationRecoveryConfig(): RotationRecoveryConfig {
  return {
    claimTimeoutMs: readPositiveInt(process.env.REFRESH_ROTATION_CLAIM_TIMEOUT_MS, DEFAULT_CLAIM_TIMEOUT_MS),
    maxAttempts: readPositiveInt(process.env.REFRESH_ROTATION_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    stateRetries: readPositiveInt(process.env.REFRESH_ROTATION_STATE_RETRIES, DEFAULT_STATE_RETRIES),
    stateRetryDelayMs: readPositiveInt(process.env.REFRESH_ROTATION_STATE_RETRY_DELAY_MS, DEFAULT_STATE_RETRY_DELAY_MS),
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Read rotation state with a bounded number of retries. A transient read failure must
 * not be mistaken for "token not found", because that path ends in a family
 * revocation. If every attempt fails the error is rethrown so the caller answers with
 * a server error instead of a false rejection.
 */
async function readWithBoundedRetry<T>(
  read: () => Promise<T>,
  config: RotationRecoveryConfig,
): Promise<T> {
  const attempts = Math.max(1, config.stateRetries);
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1 && config.stateRetryDelayMs > 0) {
        await sleep(config.stateRetryDelayMs);
      }
    }
  }
  throw lastError;
}

/**
 * Rotate a refresh token and report the outcome explicitly.
 *
 * `rotated` — a new token pair was issued (or the earlier attempt's pair recovered).
 * `rejected` — the token is definitively unusable; reuse revokes the family.
 * `unknown`  — the server cannot tell yet; retry after `retryAfterMs`.
 */
export async function rotateRefreshToken(refreshToken: string): Promise<RefreshRotationResult> {
  const config = getRotationRecoveryConfig();
  const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

  const row = await readWithBoundedRetry(() => findRefreshToken(refreshToken), config);
  if (!row) {
    return resolveUnconfirmedToken(refreshToken, tokenHash, config);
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
      return { status: 'rejected', reason: 'family_revoked' };
    }
  }

  const secret = getJwtSecret();
  let remainingTtlSec = getAuthConfig().refreshExpirySec;
  try {
    const decoded = jwt.verify(refreshToken, secret) as TokenPayload & {
      jti?: string;
    };
    if (decoded.type !== "refresh") {
      return { status: 'rejected', reason: 'invalid_token' };
    }
    if (decoded.exp) {
      remainingTtlSec = Math.max(0, decoded.exp - Math.floor(Date.now() / 1000));
    }
  } catch {
    await deleteRefreshTokenById(row.id).catch(() => {});
    return { status: 'rejected', reason: 'invalid_token' };
  }

  const familyId = row.family_id ?? generateRefreshTokenFamilyId();
  const generation = (row.generation ?? 0) + 1;

  // Tokens minted before this feature have no family; adopt them into one so the
  // very next rotation is protected.
  if (!row.family_id) {
    await createRefreshTokenFamily(familyId, row.user_address);
  }

  // Claim before writing anything. Losing the claim means another request owns this
  // rotation, so this one must not issue a second generation.
  const claim = await claimRefreshTokenRotation(
    refreshToken,
    familyId,
    row.generation ?? 0,
    row.expires_at,
    config,
  );

  if (claim.state === 'in_progress') {
    return unknownBecauseInProgress(claim.record, config);
  }
  if (claim.state === 'exhausted') {
    logger.warn('Refresh rotation attempt budget exhausted', {
      userAddress: row.user_address,
      familyId,
      attempts: claim.attemptCount,
    });
    return {
      status: 'unknown',
      reason: 'rotation_attempts_exhausted',
      retryAfterMs: config.claimTimeoutMs,
    };
  }
  if (claim.state === 'completed') {
    // The live row and a finished rotation cannot both be right; treat it as reuse.
    return revokeFamilyOnReplay(refreshToken, familyId, claim.record, row.user_address);
  }

  return issueNextGeneration({
    presentedToken: refreshToken,
    userAddress: row.user_address,
    familyId,
    generation,
    metadata: row.metadata ?? null,
    remainingTtlSec,
    oldTokenId: row.id,
    attemptCount: claim.attemptCount,
    config,
  });
}

/**
 * The presented token has no live row. It is either a replay of a rotated-out token,
 * a token revoked by another path (logout-all), or a rotation that never finished.
 */
async function resolveUnconfirmedToken(
  refreshToken: string,
  tokenHash: string,
  config: RotationRecoveryConfig,
): Promise<RefreshRotationResult> {
  const rotated = await readWithBoundedRetry(() => findRotatedRefreshToken(refreshToken), config);

  if (rotated) {
    if (rotated.status === 'completed') {
      return revokeFamilyOnReplay(refreshToken, rotated.family_id, rotated, null);
    }

    if (rotated.status === 'in_progress') {
      // Try a bounded takeover: this succeeds only if the previous claim is stale and
      // the attempt budget allows it. Otherwise the outcome stays unknown.
      const claim = await claimRefreshTokenRotation(
        refreshToken,
        rotated.family_id,
        rotated.generation,
        rotated.expires_at,
        config,
      );

      if (claim.state === 'claimed') {
        const family = await getRefreshTokenFamily(rotated.family_id);
        const userAddress = family?.user_address ?? decodeSubject(refreshToken);
        const remainingTtlSec = Math.max(
          0,
          Math.floor((rotated.expires_at.getTime() - Date.now()) / 1000),
        );
        if (remainingTtlSec <= 0) {
          return { status: 'rejected', reason: 'invalid_token' };
        }
        logger.warn('Recovering abandoned refresh-token rotation', {
          userAddress,
          familyId: rotated.family_id,
          attemptCount: claim.attemptCount,
        });
        return issueNextGeneration({
          presentedToken: refreshToken,
          userAddress,
          familyId: rotated.family_id,
          generation: rotated.generation + 1,
          metadata: null,
          remainingTtlSec,
          oldTokenId: undefined,
          attemptCount: claim.attemptCount,
          config,
        });
      }

      if (claim.state === 'completed') {
        return revokeFamilyOnReplay(refreshToken, rotated.family_id, claim.record, null);
      }

      if (claim.state === 'exhausted') {
        return {
          status: 'unknown',
          reason: 'rotation_attempts_exhausted',
          retryAfterMs: config.claimTimeoutMs,
        };
      }

      return unknownBecauseInProgress(claim.record ?? rotated, config);
    }
  }

  // No rotation record — fall back to the revocation list (e.g. logout-all).
  const revoked = await tokenRevocationService.isRevoked(tokenHash);
  if (!revoked) return { status: 'rejected', reason: 'invalid_token' };

  const userAddress = decodeSubject(refreshToken);
  await deleteAllRefreshTokensForUser(userAddress);
  await tokenRevocationService.revokeAllForUser(userAddress);
  recordAuthAuditEvent({
    action: 'revocation',
    userAddress,
    timestamp: new Date().toISOString(),
    details: { reason: 'reused_revoked_token' },
  });
  logger.warn('Reused revoked refresh token detected — all sessions revoked', { userAddress });
  return { status: 'rejected', reason: 'reused_revoked_token' };
}

/**
 * Retire the presented token and issue the next generation in the same family.
 *
 * The rotation record was already claimed by the caller, so this runs at most once per
 * claim: a retry either finds a finished record (replay) or takes over an abandoned
 * claim. Retiring the old token before issuing keeps the family at one live token
 * even if the process dies between the two writes.
 */
async function issueNextGeneration(params: {
  presentedToken: string;
  userAddress: string;
  familyId: string;
  generation: number;
  metadata: RefreshTokenMetadata | null;
  remainingTtlSec: number;
  oldTokenId: string | undefined;
  attemptCount: number;
  config: RotationRecoveryConfig;
}): Promise<RefreshRotationResult> {
  const tokenHash = createHash('sha256').update(params.presentedToken).digest('hex');

  await tokenRevocationService.addRevokedToken(tokenHash, params.remainingTtlSec);
  if (params.oldTokenId) {
    await deleteRefreshTokenById(params.oldTokenId).catch(() => {});
  }

  const metadata: RefreshTokenMetadata = {
    ...(params.metadata || {}),
    lastUsedAt: new Date().toISOString(),
  };

  let tokens: AuthTokens;
  try {
    tokens = await issueTokens(params.userAddress, metadata, {
      familyId: params.familyId,
      generation: params.generation,
    });
  } catch (error) {
    // The claim stays in flight, so the request can be retried after the claim
    // timeout instead of losing the session. Nothing was committed twice.
    logger.error('Refresh rotation failed after claim', {
      userAddress: params.userAddress,
      familyId: params.familyId,
      attemptCount: params.attemptCount,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      status: 'unknown',
      reason: 'rotation_in_progress',
      retryAfterMs: params.config.claimTimeoutMs,
    };
  }

  await completeRefreshTokenRotation(params.presentedToken, {
    successorJti: decodeTokenId(tokens.refreshToken),
    successorGeneration: params.generation,
  }).catch((error: unknown) => {
    logger.error('Failed to mark refresh rotation complete', {
      familyId: params.familyId,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  recordAuthAuditEvent({
    action: "refresh",
    userAddress: params.userAddress,
    timestamp: new Date().toISOString(),
    sessionId: undefined,
    previousSessionId: params.oldTokenId,
    details: {
      familyId: params.familyId,
      generation: params.generation,
      attemptCount: params.attemptCount,
      recovered: params.attemptCount > 1,
    },
  });

  return { status: 'rotated', tokens, recovered: params.attemptCount > 1 };
}

/**
 * Reuse detection. The rotated-out index is authoritative and works without Redis;
 * the revocation service is still consulted so tokens revoked by other paths
 * (logout-all) keep their previous behaviour.
 */
async function revokeFamilyOnReplay(
  refreshToken: string,
  familyId: string,
  rotated: RotatedTokenRow | null,
  knownUserAddress: string | null,
): Promise<RefreshRotationResult> {
  const family = await getRefreshTokenFamily(familyId);
  const userAddress = family?.user_address ?? knownUserAddress ?? decodeSubject(refreshToken);
  const revokedCount = await revokeRefreshTokenFamily(familyId, 'reused_rotated_token');

  recordAuthAuditEvent({
    action: 'revocation',
    userAddress,
    timestamp: new Date().toISOString(),
    count: revokedCount,
    details: {
      reason: 'reused_rotated_token',
      familyId,
      replayedGeneration: rotated?.generation,
    },
  });
  recordAuthSecurityEvent('suspicious_login');
  logger.warn('Reused rotated refresh token detected — token family revoked', {
    userAddress,
    familyId,
    replayedGeneration: rotated?.generation,
    sessionsRevoked: revokedCount,
  });
  return { status: 'rejected', reason: 'reused_rotated_token' };
}

/** Explicit unknown state: another request holds a live claim on this rotation. */
function unknownBecauseInProgress(
  record: RotatedTokenRow | null,
  config: RotationRecoveryConfig,
): RefreshRotationResult {
  const claimedAt = record?.claimed_at?.getTime() ?? Date.now();
  const elapsed = Date.now() - claimedAt;
  const retryAfterMs = Math.max(1000, config.claimTimeoutMs - Math.max(0, elapsed));
  logger.warn('Refresh rotation outcome unknown — claim still in flight', {
    familyId: record?.family_id,
    attemptCount: record?.attempt_count,
    retryAfterMs,
  });
  return { status: 'unknown', reason: 'rotation_in_progress', retryAfterMs };
}

/**
 * Backwards-compatible wrapper: returns the new token pair, or null when the attempt
 * was not rotated. Callers that must distinguish "not yet known" from "refused" use
 * {@link rotateRefreshToken}.
 */
export async function refreshTokens(
  refreshToken: string,
): Promise<AuthTokens | null> {
  const result = await rotateRefreshToken(refreshToken);
  return result.status === 'rotated' ? result.tokens : null;
}

function decodeTokenId(token: string): string | null {
  try {
    const decoded = jwt.decode(token) as (TokenPayload & { jti?: string }) | null;
    return decoded?.jti ?? null;
  } catch {
    return null;
  }
}

function decodeSubject(token: string): string {
  try {
    const decoded = jwt.decode(token) as (TokenPayload & { sub?: string }) | null;
    return decoded?.sub || 'unknown';
  } catch {
    return 'unknown';
  }
}
