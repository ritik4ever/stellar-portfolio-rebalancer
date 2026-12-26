import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express, { type RequestHandler } from 'express'
import request from 'supertest'

/** In-memory Redis whose availability the test controls. */
const redis = vi.hoisted(() => ({ up: true, data: new Map<string, string>() }))

vi.mock('../queue/connection.js', () => ({
    REDIS_URL: 'redis://mock',
    redisProbe: { isAvailable: async () => redis.up }
}))

vi.mock('ioredis', () => ({
    default: class {
        on() { return this }
        async get(key: string) {
            if (!redis.up) throw new Error('READONLY')
            return redis.data.get(key) ?? null
        }
        async setex(key: string, _ttl: number, value: string) {
            if (!redis.up) throw new Error('READONLY')
            redis.data.set(key, value)
        }
        async quit() { return 'OK' }
    }
}))

describe('duplicate Idempotency-Key during Redis failover', () => {
    let dir: string

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'idem-dup-'))
        process.env.DB_PATH = join(dir, 'test.db')
        redis.up = true
        redis.data.clear()
        vi.resetModules()
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        const { closeIdempotencyRedis } = await import('../services/idempotencyRedisStore.js')
        await closeIdempotencyRedis()
        const { closeIdempotencyDb } = await import('../db/idempotencyDb.js')
        closeIdempotencyDb()
        rmSync(dir, { recursive: true, force: true })
        delete process.env.DB_PATH
    })

    async function makeApp(handler: RequestHandler) {
        const { idempotencyMiddleware } = await import('../middleware/idempotency.js')
        const app = express()
        app.use(express.json())
        app.post('/rebalance', idempotencyMiddleware, handler)
        return app
    }

    const send = (app: express.Express, body: object = { amount: 1 }) =>
        request(app).post('/rebalance').set('Idempotency-Key', 'k1').send(body)

    it('runs once when Redis fails while the original is in flight', async () => {
        let finish!: () => void
        const gate = new Promise<void>((resolve) => { finish = resolve })
        let started!: () => void
        const running = new Promise<void>((resolve) => { started = resolve })
        let executions = 0
        const app = await makeApp(async (_req, res) => {
            executions += 1
            started()
            await gate
            res.status(201).json({ id: executions })
        })

        const original = send(app).then((res) => res)
        await running
        redis.up = false

        const duplicate = await send(app)
        expect(duplicate.status).toBe(409)
        expect(duplicate.body.error).toMatchObject({
            code: 'CONFLICT',
            details: { idempotencyKey: 'k1', reason: 'Request in progress' }
        })
        expect(duplicate.headers['retry-after']).toBe('5')
        expect(duplicate.headers['idempotency-store-status']).toBe('failover')

        const mismatch = await send(app, { amount: 2 })
        expect(mismatch.status).toBe(409)
        expect(mismatch.body.error.details.reason).toBe('Payload hash mismatch')

        finish()
        const first = await original
        expect(first.status).toBe(201)
        expect(first.headers['idempotency-store-status']).toBe('primary')

        const replay = await send(app)
        expect(replay.status).toBe(201)
        expect(replay.body).toEqual(first.body)
        expect(replay.headers['idempotency-replayed']).toBe('true')
        expect(executions).toBe(1)
    })

    it('replays the same response before, during and after failover', async () => {
        const { RECOVERY_PROBE_INTERVAL_MS } = await import('../services/idempotencyRedisStore.js')
        let executions = 0
        const app = await makeApp((_req, res) => { res.json({ id: ++executions }) })

        const first = await send(app)
        redis.up = false
        const during = await send(app)
        expect(during.headers['idempotency-store-status']).toBe('failover')

        redis.up = true
        const now = Date.now()
        vi.spyOn(Date, 'now').mockImplementation(() => now + RECOVERY_PROBE_INTERVAL_MS + 1000)
        await send(app) // triggers the background probe
        const after = await send(app)

        expect(after.headers['idempotency-store-status']).toBe('primary')
        expect(during.body).toEqual(first.body)
        expect(after.body).toEqual(first.body)
        expect(executions).toBe(1)
    })

    it('recovers when Redis was already down at first use', async () => {
        redis.up = false
        const { RECOVERY_PROBE_INTERVAL_MS } = await import('../services/idempotencyRedisStore.js')
        const app = await makeApp((_req, res) => { res.json({ ok: true }) })
        expect((await send(app)).headers['idempotency-store-status']).toBe('failover')

        redis.up = true
        expect((await send(app)).headers['idempotency-store-status']).toBe('failover')
        const now = Date.now()
        vi.spyOn(Date, 'now').mockImplementation(() => now + RECOVERY_PROBE_INTERVAL_MS + 1000)
        await send(app)
        expect((await send(app)).headers['idempotency-store-status']).toBe('primary')
    })

    it('frees the key when the response is not recorded', async () => {
        let executions = 0
        const app = await makeApp((_req, res) => { executions += 1; res.status(204).end() })
        await send(app).expect(204)
        await send(app).expect(204)
        expect(executions).toBe(2)
    })

    it('keeps blocking duplicates when the result cannot be saved', async () => {
        const db = await import('../db/idempotencyDb.js')
        let executions = 0
        const app = await makeApp((_req, res) => {
            executions += 1
            const circular: Record<string, unknown> = {}
            circular.self = circular
            // Unserializable body: storing throws, and so does the send.
            try { res.json(circular) } catch { res.status(500).end() }
        })
        await send(app).expect(500)
        await send(app).expect(409)
        expect(executions).toBe(1)
        expect(db.dbGetIdempotencyResult('anonymous:k1')).toBeUndefined()
    })

    it.each(['stale first', 'current first'])(
        'records only the current holder after a lapsed lease is taken over (%s)',
        async (order) => {
            const { IDEMPOTENCY_CLAIM_LEASE_MS, dbGetIdempotencyResult } = await import('../db/idempotencyDb.js')
            const pending: Array<{ amount: number; finish: () => void }> = []
            const app = await makeApp(async (req, res) => {
                await new Promise<void>((finish) => pending.push({ amount: req.body.amount, finish }))
                res.json({ amount: req.body.amount })
            })

            const stale = send(app, { amount: 1 }).then((res) => res)
            await vi.waitFor(() => expect(pending).toHaveLength(1))
            const now = Date.now()
            vi.spyOn(Date, 'now').mockImplementation(() => now + IDEMPOTENCY_CLAIM_LEASE_MS + 1000)
            const current = send(app, { amount: 2 }).then((res) => res)
            await vi.waitFor(() => expect(pending).toHaveLength(2))

            const [staleRun, currentRun] = pending
            if (order === 'stale first') {
                staleRun.finish()
                await stale
                expect(dbGetIdempotencyResult('anonymous:k1')).toBeUndefined()
                expect(redis.data.size).toBe(0)
                currentRun.finish()
                await current
            } else {
                currentRun.finish()
                await current
                staleRun.finish()
                await stale
            }

            expect(JSON.parse(dbGetIdempotencyResult('anonymous:k1')!.responseBody)).toEqual({ amount: 2 })
            await vi.waitFor(() => expect(redis.data.size).toBe(1))
            const cached = JSON.parse(redis.data.get('idempotency:anonymous:k1')!)
            expect(JSON.parse(cached.responseBody)).toEqual({ amount: 2 })
            const replay = await send(app, { amount: 2 })
            expect(replay.headers['idempotency-replayed']).toBe('true')
            expect(replay.body).toEqual({ amount: 2 })
        }
    )

    it('stores the new result when an expired row for the key still exists', async () => {
        const { dbStoreIdempotencyResult } = await import('../db/idempotencyDb.js')
        dbStoreIdempotencyResult('anonymous:k1', 'old', 'POST', '/rebalance', 200, { id: 'old' }, -2000)
        redis.up = false
        let executions = 0
        const app = await makeApp((_req, res) => { res.json({ id: ++executions }) })
        await send(app)
        const replay = await send(app)
        expect(replay.body).toEqual({ id: 1 })
        expect(executions).toBe(1)
    })

    it('reclaims a lapsed claim without letting the old holder release it', async () => {
        const db = await import('../db/idempotencyDb.js')
        const stale = db.dbClaimIdempotencyKey('k', 'h', -1)
        const fresh = db.dbClaimIdempotencyKey('k', 'h')
        expect(fresh.status).toBe('claimed')
        if (stale.status === 'claimed') db.dbReleaseIdempotencyClaim('k', stale.token)
        expect(db.dbClaimIdempotencyKey('k', 'h').status).toBe('in_progress')
    })
})
