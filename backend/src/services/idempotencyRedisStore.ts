import Redis from 'ioredis'
import { REDIS_URL, redisProbe } from '../queue/connection.js'
import { dbStoreIdempotencyResult, dbGetIdempotencyResult } from '../db/idempotencyDb.js'
import { logger } from '../utils/logger.js'
import { getRedisClientOptions } from '../config/redisConnectionOptions.js'
import type { IdempotencyRecord } from '../types/index.js'

let redis: Redis | null = null
let redisAvailable: boolean | null = null
let failoverActive = false
let nextProbeAt = 0
let probing = false

/** Minimum wait between background recovery probes while on the DB store. */
export const RECOVERY_PROBE_INTERVAL_MS = 30_000

export type IdempotencyStoreStatus = 'primary' | 'failover'

/**
 * Re-checks Redis in the background while failed over. The client's `ready`
 * event alone is not enough: no client exists if Redis was down at first use,
 * and a command can fail without the connection dropping.
 */
function scheduleRecoveryProbe(): void {
    if (probing || Date.now() < nextProbeAt) return
    probing = true
    void redisProbe.isAvailable()
        .catch(() => false)
        .then((available) => {
            if (available && failoverActive) {
                redisAvailable = true
                failoverActive = false
                logger.info('[IDEMPOTENCY-REDIS] Redis reachable again, deactivating DB failover')
            }
        })
        .finally(() => {
            nextProbeAt = Date.now() + RECOVERY_PROBE_INTERVAL_MS
            probing = false
        })
}

async function getRedis(): Promise<Redis | null> {
    if (redisAvailable === null) {
        try {
            redisAvailable = await redisProbe.isAvailable()
        } catch {
            redisAvailable = false
        }
    }
    if (!redisAvailable) {
        if (failoverActive) scheduleRecoveryProbe()
        return null
    }
    if (!redis) {
        redis = new Redis(REDIS_URL, getRedisClientOptions({ maxRetriesPerRequest: 2 }))
        redis.on('error', () => {
            if (redisAvailable) {
                logger.warn('[IDEMPOTENCY-REDIS] Redis connection error, activating DB failover')
            }
            redisAvailable = false
            failoverActive = true
        })
        
        redis.on('ready', () => {
            const wasDown = !redisAvailable
            redisAvailable = true
            if (wasDown) {
                logger.info('[IDEMPOTENCY-REDIS] Redis connection restored, deactivating DB failover')
            }
            failoverActive = false
        })
    }
    return redis
}

function activateFailover(reason: string): void {
    if (!failoverActive) {
        failoverActive = true
        redisAvailable = false
        nextProbeAt = Date.now() + RECOVERY_PROBE_INTERVAL_MS
        logger.warn('[IDEMPOTENCY-REDIS] Failover to DB-backed store activated', { reason })
    }
}

export function isFailoverActive(): boolean {
    return failoverActive
}

/** Which store is currently serving idempotency lookups. */
export function getIdempotencyStoreStatus(): IdempotencyStoreStatus {
    return failoverActive ? 'failover' : 'primary'
}

export function resetFailover(): void {
    nextProbeAt = 0
    failoverActive = false
    redisAvailable = null
}

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60
const IDEMPOTENCY_TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000

export async function storeIdempotencyResult(
    key: string,
    requestHash: string,
    method: string,
    path: string,
    statusCode: number,
    responseBody: unknown
): Promise<void> {
    try {
        const r = await getRedis()
        if (r) {
            const payload = JSON.stringify({
                key,
                requestHash,
                method,
                path,
                statusCode,
                responseBody: JSON.stringify(responseBody)
            })
            const redisKey = `idempotency:${key}`
            await r.setex(redisKey, IDEMPOTENCY_TTL_SECONDS, payload)
            dbStoreIdempotencyResult(key, requestHash, method, path, statusCode, responseBody, IDEMPOTENCY_TTL_MS)
            return
        }
        activateFailover('Redis connection unavailable')
    } catch (err) {
        activateFailover(err instanceof Error ? err.message : String(err))
    }
    dbStoreIdempotencyResult(key, requestHash, method, path, statusCode, responseBody, IDEMPOTENCY_TTL_MS)
}

export async function getIdempotencyResult(key: string): Promise<IdempotencyRecord | undefined> {
    try {
        const r = await getRedis()
        if (r) {
            const raw = await r.get(`idempotency:${key}`)
            if (raw) {
                const parsed = JSON.parse(raw) as {
                    key: string
                    requestHash: string
                    method: string
                    path: string
                    statusCode: number
                    responseBody: string
                }
                const now = new Date()
                return {
                    key: parsed.key,
                    requestHash: parsed.requestHash,
                    method: parsed.method,
                    path: parsed.path,
                    statusCode: parsed.statusCode,
                    responseBody: parsed.responseBody,
                    createdAt: new Date(now.getTime() - IDEMPOTENCY_TTL_SECONDS * 1000).toISOString(),
                    expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_SECONDS * 1000).toISOString()
                }
            }
            return dbGetIdempotencyResult(key)
        }
        activateFailover('Redis connection unavailable')
    } catch (err) {
        activateFailover(err instanceof Error ? err.message : String(err))
    }
    return dbGetIdempotencyResult(key)
}

export async function redisStoreIdempotencyResult(
    key: string,
    requestHash: string,
    method: string,
    path: string,
    statusCode: number,
    responseBody: unknown
): Promise<void> {
    return storeIdempotencyResult(key, requestHash, method, path, statusCode, responseBody)
}

export async function redisGetIdempotencyResult(key: string): Promise<IdempotencyRecord | undefined> {
    return getIdempotencyResult(key)
}

export async function closeIdempotencyRedis(): Promise<void> {
    if (redis) {
        await redis.quit()
        redis = null
        redisAvailable = null
        failoverActive = false
    }
}
