import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import type { IdempotencyRecord } from '../types/index.js'

interface IdempotencyRow {
    key: string
    request_hash: string
    method: string
    path: string
    status_code: number
    response_body: string
    created_at: string
    expires_at: string
}

/**
 * How long a claim blocks duplicates if its process dies before recording a
 * result. Must exceed the longest expected request; after it lapses the key can
 * be executed again.
 */
export const IDEMPOTENCY_CLAIM_LEASE_MS = 15 * 60 * 1000

export type IdempotencyClaim =
    | { status: 'claimed'; token: string }
    | { status: 'in_progress'; requestHash: string }
    | { status: 'completed'; record: IdempotencyRecord }

let idemDb: Database.Database | null = null

/** Close the singleton so tests can swap `DB_PATH` or delete the file (Windows holds locks while open). */
export function closeIdempotencyDb(): void {
    if (idemDb) {
        idemDb.close()
        idemDb = null
    }
}

function getDb(): Database.Database {
    if (!idemDb) {
        const dbPath = process.env.DB_PATH || './data/portfolio.db'
        idemDb = new Database(dbPath)
    }
    return idemDb
}

function ensureIdempotencyTable(): void {
    getDb().exec(`
        CREATE TABLE IF NOT EXISTS idempotency_keys (
            key TEXT PRIMARY KEY,
            request_hash TEXT NOT NULL,
            method TEXT NOT NULL,
            path TEXT NOT NULL,
            status_code INTEGER NOT NULL,
            response_body TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS idempotency_claims (
            key TEXT PRIMARY KEY,
            request_hash TEXT NOT NULL,
            token TEXT NOT NULL,
            lease_expires_at INTEGER NOT NULL
        );
    `)
}

// TTL defaults to 24 hours
export function dbStoreIdempotencyResult(
    key: string,
    requestHash: string,
    method: string,
    path: string,
    statusCode: number,
    responseBody: unknown,
    ttlMs = 24 * 60 * 60 * 1000
): void {
    ensureIdempotencyTable()
    const now = new Date()
    getDb().prepare(`
        INSERT OR IGNORE INTO idempotency_keys
            (key, request_hash, method, path, status_code, response_body, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        key,
        requestHash,
        method,
        path,
        statusCode,
        JSON.stringify(responseBody),
        now.toISOString(),
        new Date(now.getTime() + ttlMs).toISOString()
    )
}

export function dbGetIdempotencyResult(key: string): IdempotencyRecord | undefined {
    ensureIdempotencyTable()
    const row = getDb().prepare<[string], IdempotencyRow>(
        `SELECT * FROM idempotency_keys WHERE key = ? AND datetime(expires_at) > datetime('now')`
    ).get(key)
    if (!row) return undefined
    return {
        key: row.key,
        requestHash: row.request_hash,
        method: row.method,
        path: row.path,
        statusCode: row.status_code,
        responseBody: row.response_body,
        createdAt: row.created_at,
        expiresAt: row.expires_at
    }
}

/**
 * Atomically reserves `key` for one execution. Claims live only in the database,
 * so losing Redis mid-request cannot let a duplicate through. The stored result
 * is re-checked inside the transaction because the original request may have
 * finished between the caller's lookup and this claim.
 */
export function dbClaimIdempotencyKey(
    key: string,
    requestHash: string,
    leaseMs = IDEMPOTENCY_CLAIM_LEASE_MS
): IdempotencyClaim {
    ensureIdempotencyTable()
    const db = getDb()
    return db.transaction((): IdempotencyClaim => {
        const record = dbGetIdempotencyResult(key)
        if (record) return { status: 'completed', record }

        const now = Date.now()
        const held = db.prepare<[string, number], { request_hash: string }>(
            'SELECT request_hash FROM idempotency_claims WHERE key = ? AND lease_expires_at > ?'
        ).get(key, now)
        if (held) {
            return {
                status: 'in_progress',
                requestHash: held.request_hash
            }
        }

        // Any row left here has expired. Remove it, or INSERT OR IGNORE would
        // silently drop the new result.
        db.prepare('DELETE FROM idempotency_keys WHERE key = ?').run(key)

        const token = randomUUID()
        db.prepare(
            'INSERT OR REPLACE INTO idempotency_claims (key, request_hash, token, lease_expires_at) VALUES (?, ?, ?, ?)'
        ).run(key, requestHash, token, now + leaseMs)
        return { status: 'claimed', token }
    }).immediate()
}

/**
 * Records the result of a claimed execution and releases its claim atomically.
 * Returns false, storing nothing, if the lease lapsed and another request has
 * since claimed or completed the key; the caller must then not publish the
 * result anywhere else either.
 */
export function dbCompleteIdempotencyClaim(
    key: string,
    token: string,
    requestHash: string,
    method: string,
    path: string,
    statusCode: number,
    responseBody: unknown
): boolean {
    ensureIdempotencyTable()
    const db = getDb()
    return db.transaction((): boolean => {
        const holder = db.prepare<[string], { token: string }>(
            'SELECT token FROM idempotency_claims WHERE key = ?'
        ).get(key)
        if ((holder && holder.token !== token) || dbGetIdempotencyResult(key)) return false

        dbStoreIdempotencyResult(key, requestHash, method, path, statusCode, responseBody)
        dbReleaseIdempotencyClaim(key, token)
        return true
    }).immediate()
}

/** Releases a claim. The token keeps a late finisher from dropping a newer claim. */
export function dbReleaseIdempotencyClaim(key: string, token: string): void {
    ensureIdempotencyTable()
    getDb().prepare('DELETE FROM idempotency_claims WHERE key = ? AND token = ?').run(key, token)
}

// Returns number of deleted result rows (lapsed claims are purged but not counted)
export function dbCleanupExpiredIdempotencyKeys(): number {
    ensureIdempotencyTable()
    const result = getDb().prepare(
        `DELETE FROM idempotency_keys WHERE datetime(expires_at) <= datetime('now')`
    ).run()
    getDb().prepare('DELETE FROM idempotency_claims WHERE lease_expires_at <= ?').run(Date.now())
    return result.changes
}
