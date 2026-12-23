import { createHash } from 'node:crypto'
import Redis from 'ioredis'
import { REDIS_URL, isRedisAvailable } from '../queue/connection.js'
import { logger } from '../utils/logger.js'
import { getRedisClientOptions } from '../config/redisConnectionOptions.js'

const REVOKED_PREFIX = 'revoked_token:'
const REVOKED_USER_PREFIX = 'revoked_user:'
const REVOKED_USER_TTL_SEC = 7 * 24 * 60 * 60
const DEFAULT_CACHE_TTL_MS = 5_000

export type RevocationEvent =
    | { scope: 'token'; tokenHash: string; ttlSeconds: number }
    | { scope: 'user'; userAddress: string }

export type RevocationListener = (event: RevocationEvent) => void | Promise<void>

export function hashTokenForRevocation(token: string): string {
    return createHash('sha256').update(token).digest('hex')
}

class TokenRevocationService {
    private redis: Redis | null = null
    private fallbackSet: Set<string> = new Set()
    private fallbackUserSet: Set<string> = new Set()
    private tokenCache: Map<string, { revoked: boolean; expiresAt: number }> = new Map()
    private userCache: Map<string, { revoked: boolean; expiresAt: number }> = new Map()
    private listeners: Set<RevocationListener> = new Set()
    private useRedis = false
    private initialized = false
    private initPromise: Promise<void> | null = null
    private cacheTtlMs = DEFAULT_CACHE_TTL_MS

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
                this.redis.on('error', (err) => {
                    logger.error('[TOKEN_REVOCATION] Redis error', { error: err.message })
                })
                logger.info('[TOKEN_REVOCATION] Initialized with Redis')
            } else {
                logger.warn('[TOKEN_REVOCATION] Redis unavailable, using in-memory fallback')
            }
        } catch (err) {
            this.redis = null
            this.useRedis = false
            logger.error('[TOKEN_REVOCATION] Initialization failed, using in-memory fallback', {
                error: err instanceof Error ? err.message : String(err),
            })
        }

        this.initialized = true
    }

    private async ensureInit(): Promise<void> {
        await this.init()
    }

    onRevocation(listener: RevocationListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    private async emitRevocation(event: RevocationEvent): Promise<void> {
        for (const listener of this.listeners) {
            try {
                await listener(event)
            } catch (err) {
                logger.warn('[TOKEN_REVOCATION] Listener failed', {
                    scope: event.scope,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
    }

    /** Seed or inspect cache entries in tests to verify stale-cache eviction. */
    _seedCacheForTest(opts: {
        tokenHash?: string
        userAddress?: string
        revoked: boolean
        ttlMs?: number
    }): void {
        const expiresAt = Date.now() + (opts.ttlMs ?? 60_000)
        if (opts.tokenHash) {
            this.tokenCache.set(opts.tokenHash, { revoked: opts.revoked, expiresAt })
        }
        if (opts.userAddress) {
            this.userCache.set(opts.userAddress, { revoked: opts.revoked, expiresAt })
        }
    }

    invalidateCache(tokenHash?: string, userAddress?: string): void {
        if (tokenHash) this.tokenCache.delete(tokenHash)
        if (userAddress) this.userCache.delete(userAddress)
    }

    async addRevokedToken(tokenHash: string, ttlSeconds: number): Promise<void> {
        await this.ensureInit()
        const normalizedTtl = Math.max(1, Math.ceil(ttlSeconds))

        // Always record in fallbackSet as well so local/failover reads stay consistent,
        // and immediately mark cache entry as revoked (never stale-false).
        this.fallbackSet.add(tokenHash)
        this.tokenCache.set(tokenHash, {
            revoked: true,
            expiresAt: Date.now() + normalizedTtl * 1000,
        })

        if (this.useRedis && this.redis) {
            const key = `${REVOKED_PREFIX}${tokenHash}`
            await this.redis.set(key, '1', 'EX', normalizedTtl)
                .catch((err) => logger.error('[TOKEN_REVOCATION] Failed to store revoked token', { error: err.message }))
        }

        await this.emitRevocation({ scope: 'token', tokenHash, ttlSeconds: normalizedTtl })
    }

    async isRevoked(tokenHash: string): Promise<boolean> {
        await this.ensureInit()
        const cached = this.tokenCache.get(tokenHash)
        if (cached && cached.expiresAt > Date.now()) {
            return cached.revoked
        }

        let revoked = false
        if (this.useRedis && this.redis) {
            try {
                const exists = await this.redis.exists(`${REVOKED_PREFIX}${tokenHash}`)
                revoked = exists === 1 || this.fallbackSet.has(tokenHash)
            } catch {
                revoked = this.fallbackSet.has(tokenHash)
            }
        } else {
            revoked = this.fallbackSet.has(tokenHash)
        }

        this.tokenCache.set(tokenHash, {
            revoked,
            expiresAt: Date.now() + this.cacheTtlMs,
        })
        return revoked
    }

    async revokeAllForUser(userAddress: string): Promise<void> {
        await this.ensureInit()
        this.fallbackUserSet.add(userAddress)
        this.userCache.set(userAddress, {
            revoked: true,
            expiresAt: Date.now() + REVOKED_USER_TTL_SEC * 1000,
        })

        if (this.useRedis && this.redis) {
            const key = `${REVOKED_USER_PREFIX}${userAddress}`
            await this.redis.set(key, 'all', 'EX', REVOKED_USER_TTL_SEC)
                .catch((err) => logger.error('[TOKEN_REVOCATION] Failed to revoke user', { error: err.message }))
        }

        logger.warn('[TOKEN_REVOCATION] All sessions revoked for user', { userAddress })
        await this.emitRevocation({ scope: 'user', userAddress })
    }

    async isUserRevoked(userAddress: string): Promise<boolean> {
        await this.ensureInit()
        const cached = this.userCache.get(userAddress)
        if (cached && cached.expiresAt > Date.now()) {
            return cached.revoked
        }

        let revoked = false
        if (this.useRedis && this.redis) {
            try {
                const exists = await this.redis.exists(`${REVOKED_USER_PREFIX}${userAddress}`)
                revoked = exists === 1 || this.fallbackUserSet.has(userAddress)
            } catch {
                revoked = this.fallbackUserSet.has(userAddress)
            }
        } else {
            revoked = this.fallbackUserSet.has(userAddress)
        }

        this.userCache.set(userAddress, {
            revoked,
            expiresAt: Date.now() + this.cacheTtlMs,
        })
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
        this.tokenCache.clear()
        this.userCache.clear()
        this.listeners.clear()
        this.initialized = false
        this.initPromise = null
        this.useRedis = false
        this.redis = null
    }
}

export const tokenRevocationService = new TokenRevocationService()
