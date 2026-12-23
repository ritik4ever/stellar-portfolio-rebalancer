import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import express from 'express'
import request from 'supertest'

const HASH = 'a1b2c3d4'
const OWNER = 'GB7BQ5WE2ZQZ5WJH6EHJ5F6KPRKPTZ5YKJQ5ZQZQZQZQZQZQZQZQZQZQZ'
const PORTFOLIO_ID = 'portfolio-secret-id'
const CORRELATION_ID = '3f2b8c1e-9d47-4c55-8a10-6f0f5f1f2a3b'
const NOW = new Date('2026-06-01T12:00:00.000Z')

const { lines } = vi.hoisted(() => {
    process.env.DB_PATH = ':memory:'
    process.env.METRICS_ENABLED = 'true'
    process.env.METRICS_PREFIX = 'stellar_portfolio_'
    return { lines: [] as string[] }
})

// Keep the real logger (redaction and context mixin) and capture what it writes.
vi.mock('pino', async (importOriginal) => {
    const { default: pino } = await importOriginal<{ default: typeof import('pino').default }>()
    const capture = (options: object) =>
        pino({ ...options, level: 'info' }, { write: (line: string) => void lines.push(line) })
    return { default: Object.assign(capture, pino) }
})
vi.mock('../monitoring/readiness.js', () => ({ buildReadinessReport: async () => ({ status: 'ready' }) }))
vi.mock('../queue/queueMetrics.js', () => ({
    QUEUE_METRIC_NAMES: [],
    QUEUE_METRIC_STATES: [],
    getQueueMetrics: async () => ({ queues: {} }),
}))

import { portfoliosRouter } from '../api/portfolios.routes.js'
import { requestContextMiddleware } from '../middleware/requestContext.js'
import { getMetricsPayload } from '../observability/metrics.js'
import { databaseService } from '../services/databaseService.js'
import { portfolioStorage } from '../services/portfolioStorage.js'
import { getPublicShareView } from '../services/publicShare.js'
import { redactCorrelationId } from '../services/publicShareOutcome.js'
import { runWithRequestContext } from '../utils/requestContext.js'

const getShare = vi.spyOn(databaseService, 'getPublicShareByHash')
const getPortfolio = vi.spyOn(portfolioStorage, 'getPortfolio') as unknown as Mock

const share = (overrides: object = {}) => ({
    portfolioId: PORTFOLIO_ID,
    userAddress: OWNER,
    active: true,
    createdAt: '2026-05-01T00:00:00.000Z',
    revokedAt: null,
    ...overrides,
})

const outcomes = () =>
    lines.map((line) => JSON.parse(line)).filter((line) => line.event === 'public_share_outcome')

const lookup = (correlationId = CORRELATION_ID) =>
    runWithRequestContext({ requestId: correlationId, correlationId }, () => getPublicShareView(HASH))

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    lines.length = 0
    getShare.mockReset().mockReturnValue(share())
    getPortfolio.mockReset().mockResolvedValue({ id: PORTFOLIO_ID, allocations: { XLM: 100 }, totalValue: 10 })
})

afterEach(() => {
    vi.useRealTimers()
})

describe('public share outcomes', () => {
    it('records a success with the approved scope, lifetime, and correlation ID', async () => {
        expect((await lookup()).status).toBe('ok')

        expect(outcomes()).toHaveLength(1)
        expect(outcomes()[0]).toMatchObject({
            level: 'info',
            surface: 'view',
            outcome: 'success',
            reasonCode: 'SHARE_RESOLVED',
            scope: 'read_only',
            approvedAt: '2026-05-01T00:00:00.000Z',
            revokedAt: null,
            expiresAt: null,
            correlation_id: CORRELATION_ID,
        })
    })

    it('records an unknown hash without grant details', async () => {
        getShare.mockReturnValue(undefined)

        expect(await lookup()).toEqual({ status: 'not_found' })
        expect(outcomes()).toHaveLength(1)
        expect(outcomes()[0]).toMatchObject({ outcome: 'rejected', reasonCode: 'SHARE_NOT_FOUND' })
        expect(outcomes()[0]).not.toHaveProperty('scope')
    })

    it('records a revoked share without loading the portfolio', async () => {
        getShare.mockReturnValue(share({ active: false, revokedAt: '2026-05-20T00:00:00.000Z' }))

        expect(await lookup()).toEqual({ status: 'revoked' })
        expect(getPortfolio).not.toHaveBeenCalled()
        expect(outcomes()[0]).toMatchObject({
            outcome: 'rejected',
            reasonCode: 'SHARE_REVOKED',
            revokedAt: '2026-05-20T00:00:00.000Z',
        })
    })

    it('records a missing portfolio separately from an unknown hash', async () => {
        getPortfolio.mockResolvedValue(undefined)

        expect(await lookup()).toEqual({ status: 'not_found' })
        expect(outcomes()[0]).toMatchObject({ outcome: 'rejected', reasonCode: 'SHARE_PORTFOLIO_MISSING' })
    })

    it.each([
        ['one millisecond before expiry', '2026-06-01T12:00:00.001Z', 'ok', 'SHARE_RESOLVED'],
        ['exactly at expiry', '2026-06-01T12:00:00.000Z', 'expired', 'SHARE_EXPIRED'],
        ['with an unreadable expiry', 'not-a-date', 'expired', 'SHARE_EXPIRED'],
    ])('handles a share %s', async (_name, expiresAt, status, reasonCode) => {
        getShare.mockReturnValue(share({ expiresAt }))

        expect((await lookup()).status).toBe(status)
        expect(outcomes()[0]).toMatchObject({ reasonCode, expiresAt })
    })

    it('withholds the snapshot when the share expires during the read', async () => {
        getShare.mockReturnValue(share({ expiresAt: '2026-06-01T12:00:01.000Z' }))
        getPortfolio.mockImplementation(async () => {
            vi.setSystemTime(new Date('2026-06-01T12:00:02.000Z'))
            return { id: PORTFOLIO_ID }
        })

        expect(await lookup()).toEqual({ status: 'expired' })
        expect(outcomes()).toHaveLength(1)
        expect(outcomes()[0]).toMatchObject({ outcome: 'expired', reasonCode: 'SHARE_EXPIRED_DURING_READ' })
    })

    it('withholds the snapshot when the owner revokes during the read', async () => {
        getShare
            .mockReturnValueOnce(share())
            .mockReturnValueOnce(share({ active: false, revokedAt: NOW.toISOString() }))

        expect(await lookup()).toEqual({ status: 'revoked' })
        expect(outcomes()).toHaveLength(1)
        expect(outcomes()[0]).toMatchObject({
            reasonCode: 'SHARE_REVOKED_DURING_READ',
            revokedAt: NOW.toISOString(),
        })
    })

    it('records a storage failure and rethrows it', async () => {
        getPortfolio.mockRejectedValue(new Error('storage offline'))

        await expect(lookup()).rejects.toThrow('storage offline')
        expect(outcomes()).toHaveLength(1)
        expect(outcomes()[0]).toMatchObject({
            level: 'error',
            outcome: 'error',
            reasonCode: 'SHARE_LOOKUP_FAILED',
        })
    })

    it('redacts caller-supplied IDs that are not UUIDs', async () => {
        await lookup('user@example.com')

        expect(lines.join('')).not.toContain('user@example.com')
        expect(outcomes()[0].correlation_id).toMatch(/^redacted:[0-9a-f]{12}$/)
        expect(outcomes()[0].requestId).toBe(outcomes()[0].correlation_id)
        expect(redactCorrelationId(undefined)).toBeUndefined()
    })
})

describe('public share routes', () => {
    const app = express().use(requestContextMiddleware).use('/api/v1', portfoliosRouter)

    it('never logs or exports the hash, owner, or portfolio ID', async () => {
        await request(app).get(`/api/v1/portfolio/share/${HASH}`).set('X-Correlation-Id', CORRELATION_ID).expect(200)
        await request(app).get(`/api/v1/portfolio/share/${HASH}/og.png`).expect(200)

        expect(outcomes().map((line) => line.surface)).toEqual(['view', 'og_image'])
        expect(outcomes()[0].correlation_id).toBe(CORRELATION_ID)

        const metrics = await getMetricsPayload()
        expect(metrics).toMatch(/public_share_outcomes_total\{surface="og_image",outcome="success",reason_code="SHARE_RESOLVED"/)
        for (const secret of [HASH, OWNER, PORTFOLIO_ID]) {
            expect(lines.join('')).not.toContain(secret)
            expect(metrics).not.toContain(secret)
        }
        expect(lines.join('')).toContain('/api/v1/portfolio/share/[REDACTED]')
    })

    it.each(['', '/og.png'])('returns 410 for an expired share%s', async (suffix) => {
        getShare.mockReturnValue(share({ expiresAt: '2026-05-31T00:00:00.000Z' }))

        const res = await request(app).get(`/api/v1/portfolio/share/${HASH}${suffix}`).expect(410)
        expect(res.body.error).toMatchObject({ code: 'GONE', message: 'This share link has expired' })
    })
})
