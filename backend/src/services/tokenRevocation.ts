import { Redis } from 'ioredis'
import { REDIS_URL, isRedisAvailable } from '../queue/connection.js'
import { logger } from '../utils/logger.js'
import { getErrorMessage } from '../utils/helpers.js'
import { retryWithBackoff, sleep } from '../utils/randomHelper.js'
import { getRedisClientOptions, isRedisConfigured } from '../config/redisConnectionOptions.js'
import { parseTokenRevocationConfig } from '../config/tokenRevocationConfig.js'
import { isDbConfigured } from '../db/client.js'
import { isRefreshTokenHashRotated } from '../db/refreshTokenDb.js'
import { getAuthConfig } from './tokenService.js'

const REVOKED_PREFIX = 'revoked_token:'
const REVOKED_USER_PREFIX = 'revoked_user:'

/** `unknown` means no shared store could confirm an answer; it is never proof of revocation. */
export type RevocationState = 'revoked' | 'not_revoked' | 'unknown'

interface Mark {
    key: string
    value: string
    /** Absolute, so that every attempt writes the same thing. */
    expiresAt: number
    /** Only for token marks, which Postgres also records when the token is rotated. */
    tokenHash?: string
}

interface HeldMark extends Mark {
    inRedis: boolean
    inPostgres: boolean
}

const describeMark = (key: string): string =>
    key.startsWith(REVOKED_PREFIX) ? key.slice(0, REVOKED_PREFIX.length + 8) : key

/**
 * Records and answers which refresh tokens and users have been revoked.
 *
 * Redis is a shared cache of revocation marks. Rotated tokens are also in
 * `refresh_token_rotations`, so a token mark that Redis missed or lost is still
 * found. Marks are held in memory and resent to Redis until both stores have them.
 * User-wide marks are never in Postgres, so they are held until they expire.
 */
class TokenRevocationService {
    private redis: Redis | null = null
    private held = new Map<string, HeldMark>()
    private config = parseTokenRevocationConfig({}).config
    private initialized = false
    /** Single in-flight init promise shared by all concurrent callers. */
    private initPromise: Promise<void> | null = null
    private connecting: Promise<void> | null = null
    /** Changes on deinit, so that a connection finishing later is discarded. */
    private generation = 0
    private lastRecoveryAt = 0
    private settling: Promise<void> = Promise.resolve()
    private settleQueued = false
    private backgroundWrites = new Set<Promise<void>>()

    /** Memoized so that concurrent callers all wait for the same finished outcome (review #1728, round 2). */
    async init(): Promise<void> {
        if (this.initialized) return
        this.initPromise ??= this.performInit()
        return this.initPromise
    }

    private async performInit(): Promise<void> {
        const generation = this.generation
        const { config, errors } = parseTokenRevocationConfig()
        this.config = config
        for (const error of errors) logger.warn(`[TOKEN_REVOCATION] ${error} Using the default.`)

        // A Redis that accepts connections but never answers must not stall the first caller.
        await Promise.race([this.startConnecting(), sleep(this.config.attemptTimeoutMs)])
        // Stopped meanwhile, so the next use has to connect again.
        if (generation !== this.generation) return
        this.lastRecoveryAt = Date.now()
        this.initialized = true
    }

    private startConnecting(): Promise<void> {
        const attempt = this.connect().finally(() => {
            if (this.connecting === attempt) this.connecting = null
        })
        this.connecting = attempt
        return attempt
    }

    private async connect(): Promise<void> {
        const generation = this.generation
        try {
            // Not forced: that would replace a Secrets Manager password with the one in the environment.
            if (!(await isRedisAvailable())) {
                logger.warn('[TOKEN_REVOCATION] Redis unavailable, holding revocation marks in memory')
                return
            }
            if (generation !== this.generation) return
            const client = new Redis(REDIS_URL, getRedisClientOptions())
            client.on('error', (err) => {
                logger.error('[TOKEN_REVOCATION] Redis error', { error: err.message })
            })
            // The client rejects commands until it is ready.
            await Promise.race([
                new Promise<void>((resolve) => client.once('ready', () => resolve())),
                sleep(this.config.attemptTimeoutMs),
            ])
            if (generation !== this.generation) {
                client.disconnect()
                return
            }
            this.redis = client

            const onReady = (): void => {
                // A failover can lose writes Redis had accepted.
                for (const mark of this.held.values()) mark.inRedis = false
                this.queueSettle()
                logger.info('[TOKEN_REVOCATION] Connected to Redis')
            }
            client.on('ready', onReady)
            if (client.status === 'ready') onReady()
            else logger.warn('[TOKEN_REVOCATION] Redis is not ready yet, holding revocation marks in memory')
        } catch (err) {
            logger.error('[TOKEN_REVOCATION] Connecting to Redis failed, holding revocation marks in memory', {
                error: getErrorMessage(err),
            })
        }
    }

    private async ensureInit(): Promise<void> {
        await this.init()
        // Not when stopped meanwhile: that would leave a connection nobody closes.
        if (this.initialized) this.recoverInBackground()
    }

    private recoverInBackground(): void {
        if (Date.now() - this.lastRecoveryAt < this.config.redisRecheckMs) return
        this.lastRecoveryAt = Date.now()
        if (!this.redis && !this.connecting && isRedisConfigured()) void this.startConnecting()
        this.queueSettle()
    }

    /**
     * Does not wait for Redis: the caller deletes the token only after this call, so
     * waiting would leave it usable a second time for as long as Redis is slow.
     */
    async addRevokedToken(tokenHash: string, ttlSeconds: number): Promise<void> {
        const mark = this.hold({
            key: `${REVOKED_PREFIX}${tokenHash}`,
            value: '1',
            expiresAt: Date.now() + Math.max(1, Math.ceil(ttlSeconds)) * 1000,
            tokenHash,
        })
        const write = this.ensureInit().then(async () => { await this.storeInRedis(mark) })
        this.backgroundWrites.add(write)
        void write.finally(() => this.backgroundWrites.delete(write))
    }

    /** True only when the revocation is confirmed; `unknown` reads as false. */
    async isRevoked(tokenHash: string): Promise<boolean> {
        return (await this.getRevocationState(tokenHash)) === 'revoked'
    }

    async getRevocationState(tokenHash: string): Promise<RevocationState> {
        await this.ensureInit()
        const key = `${REVOKED_PREFIX}${tokenHash}`
        if (this.isHeld(key)) return 'revoked'

        // Postgres has every rotation, so retrying Redis first would only add delay.
        const cached = await this.readRedis(key, isDbConfigured() ? 1 : this.config.maxAttempts)
        if (cached === 'present') return 'revoked'
        if (isDbConfigured()) {
            try {
                const rotated = await this.withRetry(() => isRefreshTokenHashRotated(tokenHash, this.config.attemptTimeoutMs))
                return rotated ? 'revoked' : 'not_revoked'
            } catch (err) {
                return this.reportUnknown(key, 'postgres_unreadable', err)
            }
        }
        return cached === 'absent' ? 'not_revoked' : this.reportUnknown(key, 'redis_unreadable')
    }

    async revokeAllForUser(userAddress: string): Promise<void> {
        const expiresAt = Date.now() + getAuthConfig().refreshExpirySec * 1000
        await this.ensureInit()
        const mark = this.hold({ key: `${REVOKED_USER_PREFIX}${userAddress}`, value: 'all', expiresAt })
        if (await this.storeInRedis(mark)) {
            logger.warn('[TOKEN_REVOCATION] All sessions revoked for user', { userAddress })
        } else {
            logger.warn('[TOKEN_REVOCATION] Sessions revoked for user on this instance only', { userAddress })
        }
    }

    async isUserRevoked(userAddress: string): Promise<boolean> {
        await this.ensureInit()
        const key = `${REVOKED_USER_PREFIX}${userAddress}`
        return this.isHeld(key) || (await this.readRedis(key, this.config.maxAttempts)) === 'present'
    }

    private async readRedis(key: string, attempts: number): Promise<'present' | 'absent' | 'unreadable'> {
        const client = this.redis
        if (!client) return isRedisConfigured() ? 'unreadable' : 'absent'
        try {
            const exists = await this.withRetry(() => this.withTimeout(client.exists(key)), attempts)
            return exists === 1 ? 'present' : 'absent'
        } catch (err) {
            logger.warn('[TOKEN_REVOCATION] Could not read revocation mark from Redis', {
                mark: describeMark(key),
                error: getErrorMessage(err),
            })
            return 'unreadable'
        }
    }

    private reportUnknown(key: string, reason: string, err?: unknown): RevocationState {
        logger.warn('[TOKEN_REVOCATION] Revocation state unknown', {
            mark: describeMark(key),
            reason,
            ...(err === undefined ? {} : { error: getErrorMessage(err) }),
        })
        return 'unknown'
    }

    private hold(details: Mark): HeldMark {
        const mark: HeldMark = { ...details, inRedis: false, inPostgres: false }
        this.held.set(mark.key, mark)
        if (this.held.size > this.config.maxHeld) {
            this.dropExcess()
            // Only marks confirmed in Postgres can be dropped, so confirm the others now.
            if (this.held.size > this.config.maxHeld) this.queueSettle()
        }
        return mark
    }

    private isHeld(key: string): boolean {
        const mark = this.held.get(key)
        if (!mark) return false
        if (mark.expiresAt > Date.now()) return true
        this.held.delete(key)
        return false
    }

    private async storeInRedis(mark: HeldMark): Promise<boolean> {
        const client = this.redis
        if (!client) return false
        try {
            await this.withRetry(() => this.sendMark(client, mark))
            return true
        } catch (err) {
            logger.error('[TOKEN_REVOCATION] Failed to store revocation mark in Redis, holding it to resend', {
                mark: describeMark(mark.key),
                attempts: this.config.maxAttempts,
                error: getErrorMessage(err),
            })
            return false
        }
    }

    private async sendMark(client: Redis, mark: HeldMark): Promise<void> {
        // A newer revocation may have replaced this mark, and a retry must not bring back the earlier expiry.
        const latest = this.held.get(mark.key) ?? mark
        await this.withTimeout(client.set(latest.key, latest.value, 'PXAT', latest.expiresAt))
        latest.inRedis = true
    }

    /** Runs one pass at a time, with at most one more waiting. */
    private queueSettle(): void {
        if (this.settleQueued || this.held.size === 0) return
        this.settleQueued = true
        this.settling = this.settling.then(() => {
            this.settleQueued = false
            return this.settleHeld()
        })
    }

    /** Resends marks that Redis lacks and releases those that both stores have. */
    private async settleHeld(): Promise<void> {
        const client = this.redis
        const redisNeeded = client !== null || isRedisConfigured()
        let redisUsable = client !== null
        let postgresUsable = isDbConfigured()
        let resent = 0

        // A copy, because marks made meanwhile could keep this pass going for ever.
        for (const mark of [...this.held.values()]) {
            // During an await, the mark may be dropped or replaced by a newer one.
            const stillHeld = (): boolean => this.held.get(mark.key) === mark
            if (!stillHeld()) continue
            if (mark.expiresAt <= Date.now()) {
                this.held.delete(mark.key)
                continue
            }
            if (client && redisUsable && !mark.inRedis) {
                try {
                    await this.sendMark(client, mark)
                    resent++
                } catch (err) {
                    redisUsable = false
                    this.logSettleFailure('Redis', err)
                }
            }
            if (postgresUsable && mark.tokenHash && !mark.inPostgres) {
                try {
                    mark.inPostgres = await isRefreshTokenHashRotated(mark.tokenHash, this.config.attemptTimeoutMs)
                } catch (err) {
                    postgresUsable = false
                    this.logSettleFailure('Postgres', err)
                }
            }
            if (mark.inPostgres && (mark.inRedis || !redisNeeded) && stillHeld()) this.held.delete(mark.key)
        }
        this.dropExcess()
        if (resent > 0) logger.info('[TOKEN_REVOCATION] Resent held marks to Redis', { resent })
    }

    private logSettleFailure(store: string, err: unknown): void {
        logger.warn(`[TOKEN_REVOCATION] ${store} failed while settling held marks, will try again`, {
            held: this.held.size,
            error: getErrorMessage(err),
        })
    }

    private dropExcess(): void {
        const excess = this.held.size - this.config.maxHeld
        if (excess <= 0) return
        const droppable = [...this.held.values()]
            .filter((mark) => mark.inPostgres)
            .sort((a, b) => a.expiresAt - b.expiresAt)
            .slice(0, excess)
        for (const mark of droppable) this.held.delete(mark.key)
        if (droppable.length > 0) {
            logger.error('[TOKEN_REVOCATION] Too many held marks, dropped some that Postgres still has', {
                dropped: droppable.length,
                maxHeld: this.config.maxHeld,
            })
        }
    }

    private withRetry<T>(run: () => Promise<T>, attempts = this.config.maxAttempts): Promise<T> {
        return retryWithBackoff(run, attempts, this.config.retryBaseDelayMs)
    }

    /** Not done with the client's commandTimeout, which would also shorten its connection checks. */
    private async withTimeout<T>(command: Promise<T>): Promise<T> {
        const { attemptTimeoutMs } = this.config
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new Error(`Redis did not answer within ${attemptTimeoutMs} ms`)),
                attemptTimeoutMs,
            )
        })
        try {
            return await Promise.race([command, timeout])
        } finally {
            clearTimeout(timer)
        }
    }

    async deinit(): Promise<void> {
        this.generation++
        this.connecting = null
        const client = this.redis
        this.redis = null
        // quit() fails while disconnected and can hang; disconnect() stops the reconnects.
        if (client) await this.withTimeout(client.quit()).catch(() => client.disconnect())
        await this.settling
        await Promise.all(this.backgroundWrites)
        this.initialized = false
        this.initPromise = null
    }

    _resetForTest(): void {
        this.held.clear()
        this.initialized = false
        this.initPromise = null
        this.redis = null
        this.lastRecoveryAt = 0
    }
}

export const tokenRevocationService = new TokenRevocationService()
