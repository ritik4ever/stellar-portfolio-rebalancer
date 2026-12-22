import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Portfolio } from '../types/index.js'
import type { RebalanceEvent } from '../services/rebalanceHistory.js'

const portfolioMock: Portfolio = {
    id: 'port-recover-1',
    userAddress: 'GTESTUSERADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    allocations: { XLM: 60, USDC: 40 },
    threshold: 5,
    balances: { XLM: 600, USDC: 400 },
    totalValue: 1000,
    createdAt: '2025-01-01T00:00:00.000Z',
    lastRebalance: '2025-01-02T00:00:00.000Z',
}

const historyMock: RebalanceEvent[] = [
    {
        id: 'evt-1',
        portfolioId: portfolioMock.id,
        timestamp: '2025-01-02T00:00:00.000Z',
        trigger: 'threshold',
        trades: 1,
        gasUsed: '0.001 XLM',
        status: 'completed',
        isAutomatic: true,
    },
]

const getPortfolio = vi.fn(async (id: string) => (id === portfolioMock.id ? portfolioMock : null))
const getRebalanceHistory = vi.fn(async () => historyMock)
const sendEmailWithAttachment = vi.fn(async () => undefined)
const dbRecordExportScheduleRun = vi.fn()

vi.mock('../services/portfolioStorage.js', () => ({
    portfolioStorage: { getPortfolio },
}))

vi.mock('../services/serviceContainer.js', () => ({
    rebalanceHistoryService: { getRebalanceHistory },
}))

vi.mock('../services/notificationService.js', () => ({
    notificationService: { sendEmailWithAttachment },
}))

vi.mock('../db/exportScheduleDb.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../db/exportScheduleDb.js')>()
    return {
        ...actual,
        dbRecordExportScheduleRun,
    }
})

describe('portfolio export snapshot recovery (#2481)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('recovers via bounded retry when serialization is interrupted mid-file', async () => {
        const { recoverPortfolioExportSnapshot } = await import('../services/portfolioExportService.js')

        let calls = 0
        const serialize = vi.fn(async () => {
            calls++
            if (calls === 1) {
                // Simulate mid-file JSON truncation
                return '{"exportedAt":"2025-01-02T00:00:00.000Z","portfolio":'
            }
            if (calls === 2) {
                throw new Error('stream interrupted mid-file')
            }
            return JSON.stringify({ portfolioId: portfolioMock.id, ok: true })
        })

        const outcome = await recoverPortfolioExportSnapshot(portfolioMock.id, 'json', {
            maxRetries: 2,
            serialize,
        })

        expect(outcome.status).toBe('ok')
        if (outcome.status !== 'ok') return
        expect(outcome.attempts).toBe(3)
        expect(serialize).toHaveBeenCalledTimes(3)
        // Portfolio and history are read once; retries never duplicate storage reads/writes.
        expect(getPortfolio).toHaveBeenCalledTimes(1)
        expect(getRebalanceHistory).toHaveBeenCalledTimes(1)
    })

    it('returns an explicit unknown state when serialization fails across all bounded attempts', async () => {
        const { recoverPortfolioExportSnapshot, getPortfolioExport, ExportSerializationError } = await import(
            '../services/portfolioExportService.js'
        )

        const serialize = vi.fn(async () => {
            throw new Error('disk full mid-file')
        })

        const outcome = await recoverPortfolioExportSnapshot(portfolioMock.id, 'csv', {
            maxRetries: 2,
            serialize,
        })

        expect(outcome).toEqual({
            status: 'unknown',
            reason: 'disk full mid-file',
            attempts: 3,
            partialOutputDiscarded: true,
        })

        await expect(
            getPortfolioExport(portfolioMock.id, 'csv', { maxRetries: 1, serialize }),
        ).rejects.toBeInstanceOf(ExportSerializationError)
    })

    it('does not send duplicate or partial emails when scheduled export enters unknown state', async () => {
        const { runScheduledExport } = await import('../services/portfolioExportService.js')

        const schedule = {
            portfolioId: portfolioMock.id,
            userAddress: portfolioMock.userAddress,
            emailAddress: 'owner@example.com',
            frequency: 'weekly' as const,
            format: 'csv' as const,
            enabled: true,
            nextRunAt: '2025-01-09T00:00:00.000Z',
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
        }

        const result = await runScheduledExport(schedule, {
            maxRetries: 1,
            serialize: async () => {
                throw new Error('serializer aborted mid-file')
            },
        })

        expect(result.status).toBe('failed')
        expect(result.reason).toContain('export_snapshot_unknown')
        expect(sendEmailWithAttachment).not.toHaveBeenCalled()
        expect(dbRecordExportScheduleRun).toHaveBeenCalledTimes(1)
    })
})
