import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * #2483 — export snapshot tracing.
 *
 * The three outcomes an operator has to be able to see for one export version:
 * success, rejection, and a serialization interrupted part-way through the file.
 * Every record carries a correlation id and a redacted portfolio reference, and
 * nothing that identifies the portfolio owner.
 */

const mocks = vi.hoisted(() => ({
    getPortfolio: vi.fn(),
    getRebalanceHistory: vi.fn(),
    getCurrentPrices: vi.fn(),
    loggerInfo: vi.fn(),
    loggerWarn: vi.fn(),
    loggerError: vi.fn(),
}))

vi.mock('../services/portfolioStorage.js', () => ({
    portfolioStorage: { getPortfolio: mocks.getPortfolio },
}))

vi.mock('../services/serviceContainer.js', () => ({
    rebalanceHistoryService: { getRebalanceHistory: mocks.getRebalanceHistory },
}))

vi.mock('../services/reflector.js', () => ({
    ReflectorService: function ReflectorService(this: any) {
        this.getCurrentPrices = mocks.getCurrentPrices
    },
}))

vi.mock('../utils/logger.js', () => ({
    logger: {
        info: mocks.loggerInfo,
        warn: mocks.loggerWarn,
        error: mocks.loggerError,
        debug: vi.fn(),
    },
}))

import {
    createExportCorrelationId,
    getPortfolioExport,
    redactPortfolioId,
} from '../services/portfolioExportService.js'

const portfolio = {
    id: 'portfolio-abc123',
    userAddress: 'GABCDEF1234567890',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastRebalance: '2026-01-02T00:00:00.000Z',
    threshold: 5,
    allocations: { XLM: 100 },
    balances: { XLM: 10 },
} as any

const event = {
    id: 'evt-1',
    portfolioId: 'portfolio-abc123',
    timestamp: '2026-01-02T00:00:00.000Z',
    trigger: 'manual',
    trades: 1,
    gasUsed: '0.1',
    status: 'completed',
    eventSource: 'manual',
    isAutomatic: false,
    details: { fromAsset: 'XLM', toAsset: 'USDC', amount: 1 },
} as any

function snapshotLogs(spy: ReturnType<typeof vi.fn>, outcome: string) {
    return spy.mock.calls.filter(
        (call) => Array.isArray(call) && call[1] && call[1].outcome === outcome
    )
}

describe('portfolio export snapshot tracing (#2483)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getPortfolio.mockResolvedValue(portfolio)
        mocks.getRebalanceHistory.mockResolvedValue([event])
        mocks.getCurrentPrices.mockResolvedValue({})
    })

    afterEach(() => {
        vi.clearAllMocks()
    })

    it('records a success with the correlation id, row count and byte size', async () => {
        const result = await getPortfolioExport('portfolio-abc123', 'json', {
            correlationId: 'exp_test_success',
        })

        expect(result).not.toBeNull()
        const records = snapshotLogs(mocks.loggerInfo, 'success')
        expect(records).toHaveLength(1)

        const payload = records[0][1]
        expect(payload.correlationId).toBe('exp_test_success')
        expect(payload.format).toBe('json')
        expect(payload.rowsSerialized).toBe(1)
        expect(payload.bytesWritten).toBe(Buffer.byteLength(result!.body as string, 'utf8'))
        expect(payload.filename).toBe(result!.filename)
    })

    it('redacts the portfolio id instead of logging it', async () => {
        await getPortfolioExport('portfolio-abc123', 'csv')

        const payload = snapshotLogs(mocks.loggerInfo, 'success')[0][1]
        expect(payload.portfolioRef).toBe(redactPortfolioId('portfolio-abc123'))
        expect(payload.portfolioRef).not.toContain('portfolio-abc123')
        expect(JSON.stringify(payload)).not.toContain('portfolio-abc123')
        expect(JSON.stringify(payload)).not.toContain(portfolio.userAddress)
    })

    it('records a rejection when the portfolio does not exist', async () => {
        mocks.getPortfolio.mockResolvedValue(null)

        const result = await getPortfolioExport('portfolio-missing', 'json')

        expect(result).toBeNull()
        const records = snapshotLogs(mocks.loggerWarn, 'rejected')
        expect(records).toHaveLength(1)
        expect(records[0][1].reason).toBe('portfolio_not_found')
        expect(records[0][1].correlationId).toBeTruthy()
        expect(snapshotLogs(mocks.loggerInfo, 'success')).toHaveLength(0)
    })

    it('records a rejection when the history lookup fails', async () => {
        mocks.getRebalanceHistory.mockRejectedValue(new Error('history store down'))

        await expect(getPortfolioExport('portfolio-abc123', 'csv')).rejects.toThrow(
            'history store down'
        )

        const records = snapshotLogs(mocks.loggerWarn, 'rejected')
        expect(records).toHaveLength(1)
        expect(records[0][1].reason).toBe('history_lookup_failed')
        expect(records[0][1].error).toContain('history store down')
    })

    it('records an interruption when serialization stops mid-file', async () => {
        const broken = [
            { ...event, id: 'evt-1' },
            Object.defineProperty({ ...event, id: 'evt-2' }, 'timestamp', {
                get() {
                    throw new Error('serialization aborted mid-file')
                },
            }),
        ]
        mocks.getRebalanceHistory.mockResolvedValue(broken)

        await expect(getPortfolioExport('portfolio-abc123', 'csv')).rejects.toThrow(
            'serialization aborted mid-file'
        )

        const records = snapshotLogs(mocks.loggerError, 'interrupted')
        expect(records).toHaveLength(1)
        expect(records[0][1].reason).toBe('serialization_failed')
        expect(records[0][1].rowsSerialized).toBe(1)
        expect(records[0][1].correlationId).toBeTruthy()
        expect(snapshotLogs(mocks.loggerInfo, 'success')).toHaveLength(0)
    })

    it('redacts the portfolio id when an error message echoes it', async () => {
        mocks.getRebalanceHistory.mockRejectedValue(
            new Error('SQLITE_ERROR: no such portfolio: portfolio-abc123')
        )

        await expect(getPortfolioExport('portfolio-abc123', 'csv')).rejects.toThrow()

        const payload = snapshotLogs(mocks.loggerWarn, 'rejected')[0][1]
        expect(payload.error).not.toContain('portfolio-abc123')
        expect(payload.error).toContain(redactPortfolioId('portfolio-abc123'))
    })

    it('reports the rendered row count when a PDF stream fails part-way', async () => {
        const pdfkit = (await import('pdfkit')).default as any
        const original = pdfkit.prototype.text
        let calls = 0
        pdfkit.prototype.text = function patched(this: any, ...args: any[]) {
            calls += 1
            // Fail once the summary has been written but before the history table finishes.
            if (calls > 6) throw new Error('pdf stream aborted mid-file')
            return original.apply(this, args)
        }

        try {
            await expect(getPortfolioExport('portfolio-abc123', 'pdf')).rejects.toThrow(
                'pdf stream aborted mid-file'
            )
        } finally {
            pdfkit.prototype.text = original
        }

        const records = snapshotLogs(mocks.loggerError, 'interrupted')
        expect(records).toHaveLength(1)
        expect(records[0][1].reason).toBe('pdf_stream_failed')
        expect(records[0][1].rowsSerialized).toBe(0)
    })

    it('generates a distinct correlation id per export', () => {
        const first = createExportCorrelationId()
        const second = createExportCorrelationId()
        expect(first).toMatch(/^exp_/)
        expect(first).not.toBe(second)
    })
})
