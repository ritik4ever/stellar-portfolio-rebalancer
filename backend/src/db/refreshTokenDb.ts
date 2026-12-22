import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { getPool } from './client.js'
import { isDbConfigured } from './client.js'
import type { RefreshTokenMetadata } from '../types/index.js'

const tokenHash = (token: string): string =>
    createHash('sha256').update(token).digest('hex')

export interface RefreshTokenRow {
    id: string
    user_address: string
    token_hash: string
    expires_at: Date
    created_at: Date
    metadata?: RefreshTokenMetadata | null
    family_id?: string | null
    generation?: number
}

interface InMemoryEntry {
    id: string
    user_address: string
    expires_at: Date
    metadata?: RefreshTokenMetadata | null
    family_id?: string | null
    generation?: number
}

const inMemoryStore = new Map<string, InMemoryEntry>()

/** Options describing where a token sits in its rotation chain. */
export interface RefreshTokenFamilyOptions {
    familyId?: string
    generation?: number
}

export async function createRefreshToken(
    id: string,
    userAddress: string,
    token: string,
    expiresAt: Date,
    metadata?: RefreshTokenMetadata | null,
    family: RefreshTokenFamilyOptions = {}
): Promise<void> {
    const hash = tokenHash(token)
    const familyId = family.familyId ?? null
    const generation = family.generation ?? 0

    if (isDbConfigured()) {
        await getPool().query(
            `INSERT INTO refresh_tokens (id, user_address, token_hash, expires_at, metadata, family_id, generation)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, userAddress, hash, expiresAt, metadata ? JSON.stringify(metadata) : null, familyId, generation]
        )
    } else {
        inMemoryStore.set(hash, {
            id,
            user_address: userAddress,
            expires_at: expiresAt,
            metadata,
            family_id: familyId,
            generation,
        })
    }
}

export async function findRefreshToken(token: string): Promise<RefreshTokenRow | null> {
    const hash = tokenHash(token)
    if (isDbConfigured()) {
        const result = await getPool().query<RefreshTokenRow>(
            `SELECT id, user_address, token_hash, expires_at, created_at, metadata, family_id, generation
             FROM refresh_tokens WHERE token_hash = $1 AND expires_at > NOW()`,
            [hash]
        )
        const row = result.rows[0]
        if (!row) return null
        return {
            ...row,
            expires_at: new Date(row.expires_at),
            created_at: new Date(row.created_at),
            metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata
        }
    }
    const entry = inMemoryStore.get(hash)
    if (!entry || entry.expires_at <= new Date()) return null
    return {
        id: entry.id,
        user_address: entry.user_address,
        token_hash: hash,
        expires_at: entry.expires_at,
        created_at: new Date(),
        metadata: entry.metadata,
        family_id: entry.family_id ?? null,
        generation: entry.generation ?? 0
    }
}

export async function findRefreshTokenById(id: string): Promise<RefreshTokenRow | null> {
    if (isDbConfigured()) {
        const result = await getPool().query<RefreshTokenRow>(
            `SELECT id, user_address, token_hash, expires_at, created_at, metadata, family_id, generation
             FROM refresh_tokens WHERE id = $1`,
            [id]
        )
        const row = result.rows[0]
        if (!row) return null
        return {
            ...row,
            expires_at: new Date(row.expires_at),
            created_at: new Date(row.created_at),
            metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata
        }
    }
    for (const [hash, entry] of inMemoryStore) {
        if (entry.id === id) {
            return {
                id: entry.id,
                user_address: entry.user_address,
                token_hash: hash,
                expires_at: entry.expires_at,
                created_at: new Date(),
                metadata: entry.metadata,
                family_id: entry.family_id ?? null,
                generation: entry.generation ?? 0
            }
        }
    }
    return null
}

export async function deleteRefreshTokenById(id: string): Promise<boolean> {
    if (isDbConfigured()) {
        const result = await getPool().query('DELETE FROM refresh_tokens WHERE id = $1', [id])
        return (result.rowCount ?? 0) > 0
    }
    for (const [h, entry] of inMemoryStore) {
        if (entry.id === id) {
            inMemoryStore.delete(h)
            return true
        }
    }
    return false
}

export async function deleteRefreshTokenByHash(tokenHashValue: string): Promise<boolean> {
    if (isDbConfigured()) {
        const result = await getPool().query('DELETE FROM refresh_tokens WHERE token_hash = $1', [tokenHashValue])
        return (result.rowCount ?? 0) > 0
    }
    return inMemoryStore.delete(tokenHashValue)
}

export async function deleteAllRefreshTokensForUser(userAddress: string): Promise<number> {
    if (isDbConfigured()) {
        const result = await getPool().query('DELETE FROM refresh_tokens WHERE user_address = $1', [userAddress])
        return result.rowCount ?? 0
    }
    let count = 0
    for (const [h, entry] of inMemoryStore) {
        if (entry.user_address === userAddress) {
            inMemoryStore.delete(h)
            count++
        }
    }
    return count
}

export async function touchRefreshToken(id: string): Promise<void> {
    const now = new Date().toISOString()
    if (isDbConfigured()) {
        await getPool().query(
            `UPDATE refresh_tokens SET metadata = JSONB_SET(COALESCE(metadata, '{}'::jsonb), '{lastUsedAt}', to_jsonb($1::text)) WHERE id = $2`,
            [now, id]
        )
    } else {
        for (const entry of inMemoryStore.values()) {
            if (entry.id === id) {
                entry.metadata = { ...entry.metadata, lastUsedAt: now }
                break
            }
        }
    }
}

export function generateRefreshTokenId(): string {
    return randomBytes(32).toString('hex')
}

// ── refresh-token families (#1406) ─────────────────────────────────────────────
//
// A family is one login session's chain of rotated refresh tokens. Each refresh
// retires the current token (recorded in the rotations index) and issues the next
// generation. A refresh attempt that hits the rotations index is a replay of an
// already-rotated token, which revokes the whole family.

export interface RefreshTokenFamilyRow {
    id: string
    user_address: string
    current_generation: number
    revoked: boolean
    revoked_reason: string | null
}

/**
 * A rotation record is `in_progress` from the moment a request claims it until the
 * next generation has been committed (`completed`). The intermediate state is what
 * makes rotation recoverable: a token replayed while its rotation is in flight is
 * not yet a proven replay, and a stale claim may be taken over a bounded number of
 * times instead of logging the whole family out (SPR-2026-377).
 */
export type RotationStatus = 'in_progress' | 'completed'

export interface RotatedTokenRow {
    token_hash: string
    family_id: string
    generation: number
    rotated_at: Date
    expires_at: Date
    status: RotationStatus
    attempt_count: number
    claimed_at: Date | null
    completed_at: Date | null
    successor_jti: string | null
    successor_generation: number | null
}

/** Outcome of trying to claim a rotation record. */
export type RotationClaimState =
    /** This caller won the claim and may issue the next generation. */
    | 'claimed'
    /** Another request holds a live claim — the outcome is not known yet. */
    | 'in_progress'
    /** The rotation already finished — a replay. */
    | 'completed'
    /** The claim was abandoned and the attempt budget is spent. */
    | 'exhausted'

export interface RotationClaimResult {
    state: RotationClaimState
    /** Record snapshot for the non-claimed states (null when claimed). */
    record: RotatedTokenRow | null
    attemptCount: number
}

const inMemoryFamilies = new Map<string, RefreshTokenFamilyRow>()
const inMemoryRotations = new Map<string, RotatedTokenRow>()

export function generateRefreshTokenFamilyId(): string {
    return randomBytes(16).toString('hex')
}

export async function createRefreshTokenFamily(id: string, userAddress: string): Promise<void> {
    if (isDbConfigured()) {
        await getPool().query(
            `INSERT INTO refresh_token_families (id, user_address, current_generation)
             VALUES ($1, $2, 0)
             ON CONFLICT (id) DO NOTHING`,
            [id, userAddress]
        )
        return
    }
    inMemoryFamilies.set(id, {
        id,
        user_address: userAddress,
        current_generation: 0,
        revoked: false,
        revoked_reason: null,
    })
}

export async function getRefreshTokenFamily(id: string): Promise<RefreshTokenFamilyRow | null> {
    if (isDbConfigured()) {
        const result = await getPool().query<RefreshTokenFamilyRow>(
            `SELECT id, user_address, current_generation, revoked, revoked_reason
             FROM refresh_token_families WHERE id = $1`,
            [id]
        )
        return result.rows[0] ?? null
    }
    return inMemoryFamilies.get(id) ?? null
}

export async function advanceRefreshTokenFamily(id: string, generation: number): Promise<void> {
    if (isDbConfigured()) {
        await getPool().query(
            `UPDATE refresh_token_families
             SET current_generation = $1, updated_at = NOW()
             WHERE id = $2`,
            [generation, id]
        )
        return
    }
    const family = inMemoryFamilies.get(id)
    if (family) family.current_generation = generation
}

/**
 * Record a token as already rotated out, in the finished state. Used by callers that
 * retire a token outside the claim protocol; live rotation uses
 * {@link claimRefreshTokenRotation} plus {@link completeRefreshTokenRotation}.
 */
export async function recordRotatedRefreshToken(
    token: string,
    familyId: string,
    generation: number,
    expiresAt: Date
): Promise<void> {
    const hash = tokenHash(token)
    const now = new Date()
    if (isDbConfigured()) {
        await getPool().query(
            `INSERT INTO refresh_token_rotations
                 (token_hash, family_id, generation, expires_at, status, attempt_count, claimed_at, completed_at)
             VALUES ($1, $2, $3, $4, 'completed', 1, $5, $5)
             ON CONFLICT (token_hash) DO NOTHING`,
            [hash, familyId, generation, expiresAt, now]
        )
        return
    }
    if (inMemoryRotations.has(hash)) return
    inMemoryRotations.set(hash, {
        token_hash: hash,
        family_id: familyId,
        generation,
        rotated_at: now,
        expires_at: expiresAt,
        status: 'completed',
        attempt_count: 1,
        claimed_at: now,
        completed_at: now,
        successor_jti: null,
        successor_generation: null,
    })
}

/**
 * Atomically claim the rotation of a token.
 *
 * The first caller inserts the record as `in_progress` and wins. A later caller wins
 * only when the previous claim is older than `claimTimeoutMs` (the earlier request
 * died mid-rotation) and the attempt budget is not spent. Every other case is
 * reported back so the caller can answer with a definitive rejection or an explicit
 * unknown state instead of guessing.
 */
export async function claimRefreshTokenRotation(
    token: string,
    familyId: string,
    generation: number,
    expiresAt: Date,
    options: { claimTimeoutMs: number; maxAttempts: number }
): Promise<RotationClaimResult> {
    const hash = tokenHash(token)
    const maxAttempts = Math.max(1, options.maxAttempts)

    if (isDbConfigured()) {
        const claim = await getPool().query<{ attempt_count: number }>(
            `INSERT INTO refresh_token_rotations
                 (token_hash, family_id, generation, expires_at, status, attempt_count, claimed_at)
             VALUES ($1, $2, $3, $4, 'in_progress', 1, NOW())
             ON CONFLICT (token_hash) DO UPDATE
                SET status = 'in_progress',
                    attempt_count = refresh_token_rotations.attempt_count + 1,
                    claimed_at = NOW()
              WHERE refresh_token_rotations.status = 'in_progress'
                AND refresh_token_rotations.claimed_at <= NOW() - ($5::int * INTERVAL '1 millisecond')
                AND refresh_token_rotations.attempt_count < $6
             RETURNING attempt_count`,
            [hash, familyId, generation, expiresAt, Math.max(0, options.claimTimeoutMs), maxAttempts]
        )
        const claimed = claim.rows[0]
        if (claimed) {
            return { state: 'claimed', record: null, attemptCount: claimed.attempt_count }
        }
        const record = await findRotatedRefreshToken(token)
        if (!record) return { state: 'exhausted', record: null, attemptCount: maxAttempts }
        return { state: classifyClaim(record, maxAttempts), record, attemptCount: record.attempt_count }
    }

    const now = new Date()
    const existing = inMemoryRotations.get(hash)
    if (!existing) {
        inMemoryRotations.set(hash, {
            token_hash: hash,
            family_id: familyId,
            generation,
            rotated_at: now,
            expires_at: expiresAt,
            status: 'in_progress',
            attempt_count: 1,
            claimed_at: now,
            completed_at: null,
            successor_jti: null,
            successor_generation: null,
        })
        return { state: 'claimed', record: null, attemptCount: 1 }
    }

    const claimExpired =
        existing.status === 'in_progress' &&
        existing.claimed_at !== null &&
        now.getTime() - existing.claimed_at.getTime() >= Math.max(0, options.claimTimeoutMs)

    if (claimExpired && existing.attempt_count < maxAttempts) {
        existing.status = 'in_progress'
        existing.attempt_count += 1
        existing.claimed_at = now
        return { state: 'claimed', record: null, attemptCount: existing.attempt_count }
    }

    return {
        state: classifyClaim(existing, maxAttempts),
        record: { ...existing },
        attemptCount: existing.attempt_count,
    }
}

function classifyClaim(record: RotatedTokenRow, maxAttempts: number): RotationClaimState {
    if (record.status === 'completed') return 'completed'
    if (record.attempt_count >= maxAttempts) return 'exhausted'
    return 'in_progress'
}

/** Mark a claimed rotation finished and remember which token it produced. */
export async function completeRefreshTokenRotation(
    token: string,
    successor: { successorJti: string | null; successorGeneration: number | null }
): Promise<void> {
    const hash = tokenHash(token)
    const now = new Date()
    if (isDbConfigured()) {
        await getPool().query(
            `UPDATE refresh_token_rotations
                SET status = 'completed', completed_at = NOW(), successor_jti = $2, successor_generation = $3
              WHERE token_hash = $1`,
            [hash, successor.successorJti, successor.successorGeneration]
        )
        return
    }
    const entry = inMemoryRotations.get(hash)
    if (!entry) return
    entry.status = 'completed'
    entry.completed_at = now
    entry.successor_jti = successor.successorJti
    entry.successor_generation = successor.successorGeneration
}

/** Look up a token in the rotated-out index — a hit means the token was replayed. */
export async function findRotatedRefreshToken(token: string): Promise<RotatedTokenRow | null> {
    const hash = tokenHash(token)
    if (isDbConfigured()) {
        const result = await getPool().query<RotatedTokenRow>(
            `SELECT token_hash, family_id, generation, rotated_at, expires_at, status, attempt_count,
                    claimed_at, completed_at, successor_jti, successor_generation
             FROM refresh_token_rotations WHERE token_hash = $1`,
            [hash]
        )
        const row = result.rows[0]
        if (!row) return null
        return {
            ...row,
            rotated_at: new Date(row.rotated_at),
            expires_at: new Date(row.expires_at),
            claimed_at: row.claimed_at ? new Date(row.claimed_at) : null,
            completed_at: row.completed_at ? new Date(row.completed_at) : null,
        }
    }
    const entry = inMemoryRotations.get(hash)
    return entry ? { ...entry } : null
}

/**
 * Revoke an entire family: mark it revoked and delete every live token in it.
 * Returns the number of live tokens that were destroyed.
 */
export async function revokeRefreshTokenFamily(
    familyId: string,
    reason: string
): Promise<number> {
    if (isDbConfigured()) {
        await getPool().query(
            `UPDATE refresh_token_families
             SET revoked = TRUE, revoked_reason = $1, updated_at = NOW()
             WHERE id = $2`,
            [reason, familyId]
        )
        const result = await getPool().query(
            'DELETE FROM refresh_tokens WHERE family_id = $1',
            [familyId]
        )
        return result.rowCount ?? 0
    }

    const family = inMemoryFamilies.get(familyId)
    if (family) {
        family.revoked = true
        family.revoked_reason = reason
    }

    let deleted = 0
    for (const [hash, entry] of inMemoryStore) {
        if (entry.family_id === familyId) {
            inMemoryStore.delete(hash)
            deleted++
        }
    }
    return deleted
}

/** Drop rotation records whose underlying token has expired anyway. */
export async function pruneExpiredRotations(now: Date = new Date()): Promise<number> {
    if (isDbConfigured()) {
        const result = await getPool().query(
            'DELETE FROM refresh_token_rotations WHERE expires_at <= $1',
            [now]
        )
        return result.rowCount ?? 0
    }
    let pruned = 0
    for (const [hash, entry] of inMemoryRotations) {
        if (entry.expires_at <= now) {
            inMemoryRotations.delete(hash)
            pruned++
        }
    }
    return pruned
}

/** Test seam: clear the in-memory family/rotation stores. */
export function resetRefreshTokenFamilyStoreForTests(): void {
    inMemoryFamilies.clear()
    inMemoryRotations.clear()
    inMemoryStore.clear()
}
