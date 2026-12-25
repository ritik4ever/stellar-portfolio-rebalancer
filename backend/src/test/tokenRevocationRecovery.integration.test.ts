/**
 * Recovery of revocation marks when Redis fails (#2501).
 *
 * Runs the real service and ioredis client against a fake Redis server, so that
 * dropped connections and hung commands behave as they do in production.
 */
import net from 'node:net'
import { createHash } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 })

const SECRET = 'a'.repeat(48)
const USER = 'GTESTUSERADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const DAY_SEC = 24 * 60 * 60
const ORIGINAL_ENV = { ...process.env }

interface Query { text: string; values: unknown[]; query_timeout?: number }

/** As pg does: the query fails and its connection is closed. */
const queryTimeout = (ms: number): Promise<never> =>
    new Promise((_, reject) => setTimeout(() => reject(new Error('Query read timeout')), ms))

const postgres = {
    configured: false,
    down: false,
    /** Queries wait here until it resolves. */
    stuck: null as Promise<void> | null,
    checked: [] as unknown[],
    onQuery: null as (() => void) | null,
    inUse: 0,
    mostInUse: 0,
    rotations: new Map<string, Date>(),
    async query({ text, values: [hash], query_timeout: limitMs }: Query): Promise<{ rows: unknown[] }> {
        if (!text.includes('FROM refresh_token_rotations')) throw new Error(`Unexpected SQL in test: ${text}`)
        postgres.checked.push(hash)
        postgres.onQuery?.()
        postgres.mostInUse = Math.max(postgres.mostInUse, ++postgres.inUse)
        try {
            if (postgres.stuck) await Promise.race([postgres.stuck, ...(limitMs ? [queryTimeout(limitMs)] : [])])
            if (postgres.down) throw new Error('connect ECONNREFUSED postgres')
            const expiresAt = postgres.rotations.get(hash as string)
            return { rows: expiresAt && expiresAt > new Date() ? [{}] : [] }
        } finally {
            postgres.inUse--
        }
    },
}

vi.mock('../db/client.js', () => ({
    isDbConfigured: () => postgres.configured,
    getPool: () => postgres,
}))

type Mode = 'ok' | 'hang-after-apply' | 'reject' | 'silent'

class FakeRedis {
    port = 0
    mode: Mode = 'ok'
    data = new Map<string, { value: string; expiresAt: number }>()
    /** Every SET received, in order, including ones the client gave up on. */
    sets: string[][] = []
    setTimes: number[] = []
    reads = 0
    private server: net.Server | null = null
    private sockets = new Set<net.Socket>()

    async start(): Promise<void> {
        const server = net.createServer((socket) => {
            socket.setNoDelay(true)
            this.sockets.add(socket)
            socket.on('close', () => this.sockets.delete(socket))
            socket.on('error', () => {})
            let buffered = ''
            socket.on('data', (chunk) => {
                buffered += chunk.toString('latin1')
                const { commands, rest } = parseCommands(buffered)
                buffered = rest
                for (const command of commands) this.reply(socket, command)
            })
        })
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(this.port, '127.0.0.1', resolve)
        })
        this.port = (server.address() as net.AddressInfo).port
        this.server = server
    }

    async stop(): Promise<void> {
        const server = this.server
        this.server = null
        for (const socket of this.sockets) socket.destroy()
        if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    private reply(socket: net.Socket, [name, ...args]: string[]): void {
        const command = name.toUpperCase()
        if (this.mode === 'silent') return
        if (command === 'INFO') {
            const info = 'redis_version:7.0.0\r\nloading:0\r\n'
            socket.write(`$${info.length}\r\n${info}\r\n`)
            return
        }
        if (command !== 'SET' && command !== 'EXISTS') {
            socket.write('+OK\r\n')
            return
        }
        if (command === 'SET') {
            this.sets.push(args)
            this.setTimes.push(Date.now())
        }
        if (command === 'EXISTS') this.reads++
        if (this.mode === 'reject') {
            socket.write('-ERR injected failure\r\n')
            return
        }
        if (command === 'SET') {
            const [key, value, unit, amount] = args
            const expiresAt = unit.toUpperCase() === 'PXAT' ? Number(amount) : Date.now() + Number(amount) * 1000
            this.data.set(key, { value, expiresAt })
        }
        if (this.mode === 'hang-after-apply') return
        socket.write(command === 'SET' ? '+OK\r\n' : `:${this.has(args[0]) ? 1 : 0}\r\n`)
    }

    has(key: string): boolean {
        return (this.data.get(key)?.expiresAt ?? 0) > Date.now()
    }
}

function parseCommands(input: string): { commands: string[][]; rest: string } {
    const commands: string[][] = []
    let position = 0
    for (;;) {
        const header = /^\*(\d+)\r\n/.exec(input.slice(position))
        if (!header) break
        let cursor = position + header[0].length
        const args: string[] = []
        for (let i = 0; i < Number(header[1]); i++) {
            const size = /^\$(\d+)\r\n/.exec(input.slice(cursor))
            if (!size) break
            const start = cursor + size[0].length
            const end = start + Number(size[1])
            if (input.length < end + 2) break
            args.push(input.slice(start, end))
            cursor = end + 2
        }
        if (args.length < Number(header[1])) break
        commands.push(args)
        position = cursor
    }
    return { commands, rest: input.slice(position) }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const TOKEN_HASH = sha256('some-refresh-token')
const TOKEN_KEY = `revoked_token:${TOKEN_HASH}`

let redis: FakeRedis
const running: { deinit(): Promise<void>; _resetForTest(): void }[] = []
let logged: unknown[][] = []

/** Re-imports the modules, which gives an independent instance with its own memory. */
async function startInstance() {
    vi.resetModules()
    const { logger } = await import('../utils/logger.js')
    for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logged.push([level, ...args]) })
    }
    const { tokenRevocationService } = await import('../services/tokenRevocation.js')
    running.push(tokenRevocationService)
    return tokenRevocationService
}

const loggedMessages = (): string[] => logged.map(([, message]) => String(message))

const eventually = (check: () => unknown): Promise<unknown> =>
    vi.waitFor(async () => { if (!(await check())) throw new Error('not yet') }, { timeout: 10_000, interval: 10 })

const countLogged = (text: string): number => loggedMessages().filter((message) => message.includes(text)).length

async function startConnectedInstance() {
    const service = await startInstance()
    const before = countLogged('Connected to Redis')
    await service.init()
    await eventually(() => countLogged('Connected to Redis') > before)
    return service
}

const recheckOften = (): void => { process.env.TOKEN_REVOCATION_REDIS_RECHECK_MS = '20' }

const writeGivenUp = () => eventually(() => countLogged('Failed to store revocation mark in Redis') > 0)

beforeEach(async () => {
    redis = new FakeRedis()
    await redis.start()
    Object.assign(process.env, {
        JWT_SECRET: SECRET,
        REDIS_URL: `redis://127.0.0.1:${redis.port}`,
        TOKEN_REVOCATION_MAX_ATTEMPTS: '3',
        TOKEN_REVOCATION_RETRY_BASE_DELAY_MS: '5',
        TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS: '2000',
        // Long, so that no background pass writes beside the attempts a test counts.
        TOKEN_REVOCATION_REDIS_RECHECK_MS: '60000',
    })
    delete process.env.REDIS_HOST
    postgres.configured = false
    postgres.down = false
    postgres.stuck = null
    postgres.checked = []
    postgres.onQuery = null
    postgres.inUse = 0
    postgres.mostInUse = 0
    logged = []
    postgres.rotations.clear()
})

afterEach(async () => {
    for (const service of running.splice(0)) {
        await service.deinit()
        service._resetForTest()
    }
    await redis.stop()
    process.env = { ...ORIGINAL_ENV }
})

describe('storing revocation marks', () => {
    it('stores the very first mark after startup', async () => {
        const service = await startInstance()
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await eventually(() => redis.has(TOKEN_KEY))
    })

    it('still reports a token as revoked when every Redis write failed', async () => {
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()
        expect(redis.sets).toHaveLength(3)

        redis.mode = 'ok'
        expect(redis.has(TOKEN_KEY)).toBe(false)
        expect(await service.isRevoked(TOKEN_HASH)).toBe(true)
    })

    it('writes the same mark on every attempt when Redis applies it but never answers', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        const service = await startConnectedInstance()
        redis.mode = 'hang-after-apply'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()

        expect(redis.sets).toHaveLength(3)
        expect(new Set(redis.sets.map((args) => args.join(' '))).size).toBe(1)
        expect(redis.sets[0].slice(0, 3)).toEqual([TOKEN_KEY, '1', 'PXAT'])
        expect(redis.data.size).toBe(1)
    })

    it('doubles the wait before each retry', async () => {
        process.env.TOKEN_REVOCATION_RETRY_BASE_DELAY_MS = '40'
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()

        const [first, second, third] = redis.setTimes
        expect(second - first).toBeGreaterThanOrEqual(38)
        expect(third - second).toBeGreaterThanOrEqual(78)
    })

    it('does not stall the first reader on a Redis that never answers', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        redis.mode = 'silent'
        const service = await startInstance()
        const startedAt = Date.now()
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('unknown')
        // The connection check itself takes 15 seconds to give up.
        expect(Date.now() - startedAt).toBeLessThan(5_000)
        expect(countLogged('Connected to Redis')).toBe(0)
    })

    it('does not claim to be connected before Redis is ready', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        redis.mode = 'silent'
        const REDIS_URL = process.env.REDIS_URL
        vi.doMock('../queue/connection.js', () => ({ REDIS_URL, isRedisAvailable: async () => true }))
        try {
            const service = await startInstance()
            await service.init()
            await eventually(() => countLogged('Redis is not ready yet') === 1)
            expect(countLogged('Connected to Redis')).toBe(0)
        } finally {
            vi.doUnmock('../queue/connection.js')
        }
    })

    it('connects again after being stopped while still starting', async () => {
        const service = await startInstance()
        const starting = service.init()
        await service.deinit()
        await starting
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await eventually(() => redis.has(TOKEN_KEY))
    })

    it('stays stopped when a caller was still waiting for it to start', async () => {
        const service = await startInstance()
        const waiting = service.getRevocationState(TOKEN_HASH)
        await service.deinit()
        await waiting
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(countLogged('Connected to Redis')).toBe(0)
    })

    it('never logs a full token hash', async () => {
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()
        await service.getRevocationState(sha256('another-token'))

        const output = JSON.stringify(logged)
        expect(output).toContain(TOKEN_HASH.slice(0, 8))
        expect(output).not.toContain(TOKEN_HASH)
        expect(output).not.toContain(sha256('another-token'))
    })

    it('honours TOKEN_REVOCATION_MAX_ATTEMPTS', async () => {
        process.env.TOKEN_REVOCATION_MAX_ATTEMPTS = '1'
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()
        expect(redis.sets).toHaveLength(1)
    })

    it('forgets a mark once the token would have expired anyway', async () => {
        const service = await startConnectedInstance()
        await service.addRevokedToken(TOKEN_HASH, 2)
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('revoked')
        await eventually(async () => (await service.getRevocationState(TOKEN_HASH)) === 'not_revoked')
    })
})

describe('recovering after an outage', () => {
    it('resends held marks when Redis reconnects, so other instances see them', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '300'
        const writer = await startConnectedInstance()
        await redis.stop()
        await writer.addRevokedToken(TOKEN_HASH, DAY_SEC)
        expect(redis.has(TOKEN_KEY)).toBe(false)

        await redis.start()
        await eventually(() => redis.has(TOKEN_KEY))
        const reader = await startConnectedInstance()
        expect(await reader.getRevocationState(TOKEN_HASH)).toBe('revoked')
    })

    it('resends held marks when Redis starts answering again without a reconnect', async () => {
        recheckOften()
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await writeGivenUp()
        redis.mode = 'ok'
        await eventually(async () => {
            await service.getRevocationState('another-token')
            return redis.has(TOKEN_KEY)
        })
    })

    it('restores marks that a failover lost after accepting them', async () => {
        const service = await startConnectedInstance()
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await eventually(() => redis.has(TOKEN_KEY))
        await redis.stop()
        redis.data.clear()

        await redis.start()
        await eventually(() => redis.has(TOKEN_KEY))
    })

    it('finds Redis after starting without it', async () => {
        recheckOften()
        await redis.stop()
        const service = await startInstance()
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('revoked')

        await redis.start()
        await eventually(async () => {
            await service.getRevocationState('another-token')
            return redis.has(TOKEN_KEY)
        })
    })
})

describe('looking for Redis again', () => {
    it.each([
        { recheckMs: '60000', expected: 1 },
        { recheckMs: '10', expected: 3 },
    ])('waits TOKEN_REVOCATION_REDIS_RECHECK_MS=$recheckMs between tries', async ({ recheckMs, expected }) => {
        process.env.TOKEN_REVOCATION_REDIS_RECHECK_MS = recheckMs
        const isRedisAvailable = vi.fn(async () => false)
        vi.doMock('../queue/connection.js', () => ({ REDIS_URL: '', isRedisAvailable }))
        try {
            const service = await startInstance()
            for (let i = 0; i < 3; i++) {
                await service.getRevocationState(TOKEN_HASH)
                await new Promise((resolve) => setTimeout(resolve, 15))
            }
            expect(isRedisAvailable).toHaveBeenCalledTimes(expected)
            // Forcing a refresh would drop a password that came from Secrets Manager.
            expect(isRedisAvailable).not.toHaveBeenCalledWith(true)
        } finally {
            vi.doUnmock('../queue/connection.js')
        }
    })

    it('closes a connection check that failed', async () => {
        const disconnect = vi.fn()
        vi.doMock('ioredis', () => ({
            default: class {
                on(): void {}
                async connect(): Promise<void> {}
                async ping(): Promise<void> { throw new Error('Command timed out') }
                disconnect = disconnect
            },
        }))
        try {
            vi.resetModules()
            const { isRedisAvailable } = await import('../queue/connection.js')
            expect(await isRedisAvailable()).toBe(false)
            expect(disconnect).toHaveBeenCalledTimes(1)
        } finally {
            vi.doUnmock('ioredis')
        }
    })
})

describe('answering "unknown"', () => {
    it('does not claim a token is fine when no store can be read', async () => {
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('unknown')
        expect(await service.isRevoked(TOKEN_HASH)).toBe(false)
    })

    it('is unknown when the configured Redis was down at startup', async () => {
        await redis.stop()
        const service = await startInstance()
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('unknown')
    })

    it('is a plain "not revoked" when no Redis is configured', async () => {
        delete process.env.REDIS_URL
        vi.doMock('../queue/connection.js', () => ({ REDIS_URL: '', isRedisAvailable: async () => false }))
        try {
            const service = await startInstance()
            expect(await service.getRevocationState(TOKEN_HASH)).toBe('not_revoked')
            await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
            expect(await service.getRevocationState(TOKEN_HASH)).toBe('revoked')
        } finally {
            vi.doUnmock('../queue/connection.js')
        }
    })
})

describe('with Postgres as the lasting record', () => {
    beforeEach(() => { postgres.configured = true })

    it('finds a rotated token on another instance when Redis never got the mark', async () => {
        redis.mode = 'reject'
        postgres.rotations.set(TOKEN_HASH, new Date(Date.now() + DAY_SEC * 1000))
        const other = await startConnectedInstance()
        expect(await other.getRevocationState(TOKEN_HASH)).toBe('revoked')

        redis.mode = 'ok'
        expect(await other.getRevocationState(TOKEN_HASH)).toBe('revoked')
        expect(await other.getRevocationState('another-token')).toBe('not_revoked')
    })

    it('is unknown when Postgres cannot confirm that Redis has no mark', async () => {
        const service = await startConnectedInstance()
        postgres.down = true
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('unknown')
    })

    it('is unknown when Postgres never answers, instead of holding up the request', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        const service = await startConnectedInstance()
        postgres.stuck = new Promise(() => {})
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('unknown')
        expect(postgres.checked).toHaveLength(3)
    })

    it('drops only marks that Postgres has when too many are held', async () => {
        process.env.TOKEN_REVOCATION_MAX_HELD = '2'
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        const rotated = new Date(Date.now() + DAY_SEC * 1000)
        // Expires before the others, but its rotation row was never written.
        await service.addRevokedToken('only-in-memory', DAY_SEC)
        postgres.rotations.set('in-postgres-1', rotated).set('in-postgres-2', rotated)
        await service.addRevokedToken('in-postgres-1', DAY_SEC * 2)
        await service.addRevokedToken('in-postgres-2', DAY_SEC * 3)
        await eventually(() => loggedMessages().some((message) => message.includes('Too many held marks')))

        postgres.down = true
        expect(await service.getRevocationState('only-in-memory')).toBe('revoked')
        expect(await service.getRevocationState('in-postgres-1')).toBe('unknown')
        expect(await service.getRevocationState('in-postgres-2')).toBe('revoked')
    })

    it('lets go of a mark once both stores have it', async () => {
        recheckOften()
        postgres.rotations.set(TOKEN_HASH, new Date(Date.now() + DAY_SEC * 1000))
        const service = await startConnectedInstance()
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await eventually(() => redis.has(TOKEN_KEY))
        await eventually(async () => {
            await service.getRevocationState('another-token')
            return postgres.checked.includes(TOKEN_HASH)
        })

        redis.data.clear()
        postgres.rotations.clear()
        await eventually(async () => (await service.getRevocationState(TOKEN_HASH)) === 'not_revoked')
    })

    it('still resends to Redis while a Postgres query is stuck', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
        await service.addRevokedToken(sha256('second-token'), DAY_SEC)
        await eventually(() => countLogged('Failed to store revocation mark in Redis') === 2)

        let release = (): void => {}
        postgres.stuck = new Promise((resolve) => { release = resolve })
        redis.mode = 'ok'
        await redis.stop()
        await redis.start()
        await eventually(() => redis.has(TOKEN_KEY) && redis.has(`revoked_token:${sha256('second-token')}`))
        release()
    })

    it('reads Redis once for a token, because Postgres can answer instead', async () => {
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        expect(await service.getRevocationState(TOKEN_HASH)).toBe('not_revoked')
        expect(redis.reads).toBe(1)
    })

    it('finishes a background pass while new marks keep arriving', async () => {
        recheckOften()
        const service = await startConnectedInstance()
        const timesChecked = () => postgres.checked.filter((hash) => hash === TOKEN_HASH).length
        // Every check brings another mark, so a pass that took them in would go on for ever.
        postgres.onQuery = () => {
            if (timesChecked() < 2) void service.addRevokedToken(sha256(`token-${postgres.checked.length}`), DAY_SEC)
        }
        try {
            await service.addRevokedToken(TOKEN_HASH, DAY_SEC)
            await eventually(async () => {
                await service.getRevocationState('another-token')
                return timesChecked() >= 2
            })
        } finally {
            postgres.onQuery = null
        }
    })

    it('does not pile up queries while Postgres is stuck', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        process.env.TOKEN_REVOCATION_MAX_HELD = '1'
        const service = await startConnectedInstance()
        let release = (): void => {}
        postgres.stuck = new Promise((resolve) => { release = resolve })
        // Over the limit, every new mark asks for another pass.
        await eventually(async () => {
            await service.addRevokedToken(sha256(`token-${Math.random()}`), DAY_SEC)
            return postgres.checked.length >= 4
        })
        expect(postgres.mostInUse).toBe(1)
        release()
    })

})

describe('user-wide marks', () => {
    const USER_KEY = `revoked_user:${USER}`

    it('last as long as the configured refresh token lifetime', async () => {
        process.env.JWT_REFRESH_EXPIRY_SEC = String(30 * DAY_SEC)
        const service = await startConnectedInstance()
        const before = Date.now()
        await service.revokeAllForUser(USER)
        expect(redis.data.get(USER_KEY)!.expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY_SEC * 1000)
        expect(countLogged('All sessions revoked for user')).toBe(1)
    })

    it.each([true, false])('reach other instances once Redis works again (Postgres configured: %s)', async (configured) => {
        postgres.configured = configured
        recheckOften()
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        await service.revokeAllForUser(USER)
        expect(countLogged('Sessions revoked for user on this instance only')).toBe(1)
        expect(countLogged('All sessions revoked for user')).toBe(0)
        expect(await service.isUserRevoked(USER)).toBe(true)

        redis.mode = 'ok'
        await eventually(async () => {
            await service.isUserRevoked('GSOMEONEELSE')
            return redis.has(USER_KEY)
        })
        const other = await startConnectedInstance()
        expect(await other.isUserRevoked(USER)).toBe(true)
        expect(await other.isUserRevoked('GSOMEONEELSE')).toBe(false)
    })

    it('keep the later expiry when an older revocation is still being retried', async () => {
        process.env.TOKEN_REVOCATION_RETRY_BASE_DELAY_MS = '300'
        const service = await startConnectedInstance()
        redis.mode = 'reject'
        const older = service.revokeAllForUser(USER)
        await eventually(() => redis.sets.length === 1)
        await new Promise((resolve) => setTimeout(resolve, 10))

        redis.mode = 'ok'
        await service.revokeAllForUser(USER)
        const later = redis.data.get(USER_KEY)!.expiresAt
        expect(later).toBeGreaterThan(Number(redis.sets[0][3]))
        await older
        expect(redis.sets).toHaveLength(3)
        expect(redis.data.get(USER_KEY)!.expiresAt).toBe(later)
    })

    it('are read again when Redis fails', async () => {
        const service = await startConnectedInstance()
        redis.data.set(USER_KEY, { value: 'all', expiresAt: Date.now() + DAY_SEC * 1000 })
        redis.mode = 'reject'
        const reading = service.isUserRevoked(USER)
        await eventually(() => redis.reads > 0)
        redis.mode = 'ok'
        expect(await reading).toBe(true)
    })
})

describe('refreshing while Redis fails', () => {
    async function startAuth() {
        await startConnectedInstance()
        const auth = await import('../services/authService.js')
        const db = await import('../db/refreshTokenDb.js')
        return { ...auth, ...db }
    }

    it.each<Mode>(['reject', 'hang-after-apply'])('refuses a second use of the token while the mark is retried (%s)', async (mode) => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '400'
        process.env.TOKEN_REVOCATION_RETRY_BASE_DELAY_MS = '400'
        const auth = await startAuth()
        const session = await auth.issueTokens(USER)
        redis.mode = mode

        const first = auth.refreshTokens(session.refreshToken)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(await auth.refreshTokens(session.refreshToken)).toBeNull()
        expect(await first).not.toBeNull()
        expect(auth.getRecentAuthAuditEvents(100).filter((e) => e.action === 'refresh')).toHaveLength(1)
    })

    it('rotates exactly once however often the mark is retried', async () => {
        process.env.TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS = '100'
        const auth = await startAuth()
        const first = await auth.issueTokens(USER)
        redis.mode = 'hang-after-apply'
        const second = await auth.refreshTokens(first.refreshToken)

        await writeGivenUp()
        expect(redis.sets).toHaveLength(3)
        const row = await auth.findRefreshToken(second!.refreshToken)
        expect(row?.generation).toBe(1)
        expect(await auth.findRefreshToken(first.refreshToken)).toBeNull()
        expect(await auth.deleteAllRefreshTokensForUser(USER)).toBe(1)
        expect(auth.getRecentAuthAuditEvents(100).filter((e) => e.action === 'refresh')).toHaveLength(1)
    })

    it('refuses an unrecognised token without signing the user out when the state is unknown', async () => {
        const auth = await startAuth()
        const session = await auth.issueTokens(USER)
        redis.mode = 'reject'
        const forged = jwt.sign({ sub: USER, type: 'refresh' }, 'not-the-real-secret')

        expect(await auth.refreshTokens(forged)).toBeNull()
        expect(await auth.findRefreshToken(session.refreshToken)).not.toBeNull()
        expect(auth.getRecentAuthAuditEvents(100).filter((e) => e.action === 'revocation')).toHaveLength(0)
    })
})

describe('parseTokenRevocationConfig', () => {
    it('uses defaults for missing values and reports invalid ones', async () => {
        const { parseTokenRevocationConfig } = await import('../config/tokenRevocationConfig.js')
        const defaults = {
            maxAttempts: 3, retryBaseDelayMs: 100, attemptTimeoutMs: 500, redisRecheckMs: 30_000, maxHeld: 10_000,
        }
        expect(parseTokenRevocationConfig({})).toEqual({ config: defaults, errors: [] })

        const { config, errors } = parseTokenRevocationConfig({
            TOKEN_REVOCATION_MAX_ATTEMPTS: '0',
            TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS: '2s',
            TOKEN_REVOCATION_MAX_HELD: '50',
        })
        expect(config).toEqual({ ...defaults, maxHeld: 50 })
        expect(errors).toHaveLength(2)
    })

    it('refuses settings that would make a revocation wait too long', async () => {
        const { parseTokenRevocationConfig } = await import('../config/tokenRevocationConfig.js')
        const parse = (attempts: number, delay: number, timeout: number) => parseTokenRevocationConfig({
            TOKEN_REVOCATION_MAX_ATTEMPTS: String(attempts),
            TOKEN_REVOCATION_RETRY_BASE_DELAY_MS: String(delay),
            TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS: String(timeout),
        })
        expect(parse(5, 500, 2_000).errors).toEqual([])
        expect(parse(6, 501, 2_001).errors).toHaveLength(3)
        expect(parse(6, 501, 2_001).config).toEqual(parseTokenRevocationConfig({}).config)
    })

    it('is reported in the log when a value is invalid', async () => {
        process.env.TOKEN_REVOCATION_MAX_ATTEMPTS = 'lots'
        const service = await startInstance()
        await service.init()
        expect(loggedMessages()).toContainEqual(
            expect.stringContaining("TOKEN_REVOCATION_MAX_ATTEMPTS 'lots' is invalid"),
        )
    })

    it('counts Redis as configured only when a server is named', async () => {
        const { isRedisConfigured } = await import('../config/redisConnectionOptions.js')
        expect(isRedisConfigured({})).toBe(false)
        expect(isRedisConfigured({ REDIS_SECRET_ARN: 'arn:aws:secretsmanager:example' })).toBe(false)
        expect(isRedisConfigured({ REDIS_HOST: 'cache:6379' })).toBe(true)
        expect(isRedisConfigured({ REDIS_URL: 'redis://cache:6379' })).toBe(true)
    })
})
