import { createHash, randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { REDIS_URL, isRedisAvailable } from '../queue/connection.js'
import { logger } from '../utils/logger.js'
import { getCorrelationId, runWithRequestContext } from '../utils/requestContext.js'
import { getRedisClientOptions } from '../config/redisConnectionOptions.js'

const REVOKED_PREFIX = 'revoked_token:'
const REVOKED_USER_PREFIX = 'revoked_user:'
const REVOKED_USER_TTL_SEC = 7 * 24 * 60 * 60

type Scope = 'token' | 'user' | 'store'
type Outcome = 'success' | 'rejected' | 'cache_stale' | 'unavailable'

// Correlate a request without copying caller-controlled header values into logs.
// Outside a request context each operation gets its own opaque identifier.
const correlationId = (): string => `rev-${createHash('sha256')
    .update(getCorrelationId() || randomUUID()).digest('hex')}`

function recordOutcome(
    outcome: Outcome, scope: Scope, operation: 'write' | 'check' | 'initialize' | 'transport',
    store: 'redis' | 'memory', correlation: string,
): void {
    const level = outcome === 'success' ? 'info' : 'warn'
    // The logger's context mixin must not reintroduce the original correlation
    // header (or a request ID that contains the same sensitive value).
    runWithRequestContext({ correlationId: correlation }, () => logger[level]({
        event: 'revocation_propagation', outcome, scope, operation, store,
        correlation_id: correlation,
    }, 'Revocation propagation outcome'))
}

class TokenRevocationService {
    private redis: Redis | null = null
    private fallbackSet: Set<string> = new Set()
    private fallbackUserSet: Set<string> = new Set()
    private useRedis = false
    private initialized = false
    /** Single in-flight init promise shared by all concurrent callers. */
    private initPromise: Promise<void> | null = null

    /**
     * Initializes the revocation store: Redis with the shared failover-aware
     * options when available, otherwise a per-process in-memory fallback
     * (single-node deployments only).
     *
     * Review #1728 (round 2): `initialized` used to flip to true *before* the
     * async Redis probe completed. A concurrent `addRevokedToken()` during
     * that window saw `initialized && !useRedis`, wrote the revocation only
     * to the in-memory fallback set, and every later `isRevoked()` read went
     * to Redis — which never received it, silently losing the revocation.
     * Init is now memoized in a shared promise and `initialized` is set only
     * after the probe resolves, so concurrent callers all await the same
     * fully-initialized outcome.
     */
    async init(): Promise<void> {
        if (this.initialized) return
        this.initPromise ??= this.performInit()
        return this.initPromise
    }

    private async performInit(): Promise<void> {
        try {
            this.useRedis = await isRedisAvailable()

            if (this.useRedis) {
                this.redis = new Redis(REDIS_URL, getRedisClientOptions())
                this.redis.on('error', () => {
                    recordOutcome('unavailable', 'store', 'transport', 'redis', correlationId())
                })
                recordOutcome('success', 'store', 'initialize', 'redis', correlationId())
            } else {
                recordOutcome('unavailable', 'store', 'initialize', 'memory', correlationId())
            }
        } catch {
            this.redis = null
            this.useRedis = false
            recordOutcome('unavailable', 'store', 'initialize', 'memory', correlationId())
        }

        this.initialized = true
    }

    private async ensureInit(): Promise<void> {
        await this.init()
    }

    async addRevokedToken(tokenHash: string, ttlSeconds: number): Promise<void> {
        const correlation = correlationId()
        await this.ensureInit()
        if (this.useRedis && this.redis) {
            try {
                await this.redis.set(`${REVOKED_PREFIX}${tokenHash}`, '1', 'EX', Math.max(1, Math.ceil(ttlSeconds)))
            } catch {
                recordOutcome('cache_stale', 'token', 'write', 'redis', correlation)
                return
            }
            recordOutcome('success', 'token', 'write', 'redis', correlation)
        } else {
            this.fallbackSet.add(tokenHash)
            recordOutcome('success', 'token', 'write', 'memory', correlation)
        }
    }

    async isRevoked(tokenHash: string): Promise<boolean> {
        return this.checkRevoked('token', tokenHash)
    }

    async revokeAllForUser(userAddress: string): Promise<void> {
        const correlation = correlationId()
        await this.ensureInit()
        if (this.useRedis && this.redis) {
            try {
                await this.redis.set(`${REVOKED_USER_PREFIX}${userAddress}`, 'all', 'EX', REVOKED_USER_TTL_SEC)
            } catch {
                recordOutcome('cache_stale', 'user', 'write', 'redis', correlation)
                return
            }
            recordOutcome('success', 'user', 'write', 'redis', correlation)
        } else {
            this.fallbackUserSet.add(userAddress)
            recordOutcome('success', 'user', 'write', 'memory', correlation)
        }
    }

    async isUserRevoked(userAddress: string): Promise<boolean> {
        return this.checkRevoked('user', userAddress)
    }

    private async checkRevoked(scope: 'token' | 'user', subject: string): Promise<boolean> {
        const correlation = correlationId()
        await this.ensureInit()
        const fallback = scope === 'token' ? this.fallbackSet : this.fallbackUserSet
        let store: 'redis' | 'memory' = 'memory'
        let revoked = fallback.has(subject)
        if (this.useRedis && this.redis) {
            try {
                const prefix = scope === 'token' ? REVOKED_PREFIX : REVOKED_USER_PREFIX
                revoked = await this.redis.exists(`${prefix}${subject}`) === 1
                store = 'redis'
            } catch {
                // The existing fallback decision is retained; it may be stale.
                recordOutcome('cache_stale', scope, 'check', 'redis', correlation)
            }
        }
        if (revoked) recordOutcome('rejected', scope, 'check', store, correlation)
        return revoked
    }

    async deinit(): Promise<void> {
        if (this.redis) {
            await this.redis.quit().catch(() => {})
            this.redis = null
        }
        this.initialized = false
        this.initPromise = null
    }

    _resetForTest(): void {
        this.fallbackSet.clear()
        this.fallbackUserSet.clear()
        this.initialized = false
        this.initPromise = null
        this.useRedis = false
        this.redis = null
    }
}

export const tokenRevocationService = new TokenRevocationService()
