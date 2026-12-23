import type { Portfolio } from '../types/index.js'
import type { RebalanceEvent } from './rebalanceHistory.js'
import { portfolioStorage } from './portfolioStorage.js'
import { rebalanceHistoryService } from './serviceContainer.js'
import { ReflectorService } from './reflector.js'
import PDFDocument from 'pdfkit'
import { logger } from '../utils/logger.js'
import { AppError } from '../utils/apiErrors.js'
import {
    dbDeleteExportSchedule,
    dbGetExportSchedule,
    dbListDueExportSchedules,
    dbListExportSchedulesForUser,
    dbRecordExportScheduleRun,
    dbUpsertExportSchedule,
    WEEK_MS,
    type ExportSchedule,
    type ExportScheduleFrequency,
} from '../db/exportScheduleDb.js'

const EXPORT_HISTORY_LIMIT = 10_000

export interface ExportJsonPayload {
    exportedAt: string
    portfolioId: string
    portfolio: Portfolio
    rebalanceHistory: RebalanceEvent[]
    meta: { format: 'json'; purpose: 'GDPR data export' }
}

export function buildExportJson(
    portfolio: Portfolio,
    history: RebalanceEvent[]
): ExportJsonPayload {
    return {
        exportedAt: new Date().toISOString(),
        portfolioId: portfolio.id,
        portfolio,
        rebalanceHistory: history,
        meta: { format: 'json', purpose: 'GDPR data export' }
    }
}

const csvEscape = (v: unknown): string => {
    const s = v === null || v === undefined ? '' : String(v)
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
    return s
}

export function buildExportCsv(history: RebalanceEvent[]): string {
    const headers = [
        'id', 'portfolioId', 'timestamp', 'trigger', 'trades', 'gasUsed', 'status',
        'eventSource', 'onChainTxHash', 'isAutomatic', 'fromAsset', 'toAsset', 'amount'
    ]
    const rows = history.map((e) => [
        e.id,
        e.portfolioId,
        e.timestamp,
        e.trigger,
        e.trades,
        e.gasUsed,
        e.status,
        e.eventSource ?? '',
        e.onChainTxHash ?? '',
        e.isAutomatic ? 'true' : 'false',
        e.details?.fromAsset ?? '',
        e.details?.toAsset ?? '',
        e.details?.amount ?? ''
    ])
    const head = headers.join(',')
    const body = rows.map((r) => r.map(csvEscape).join(',')).join('\n')
    return `${head}\n${body}\n`
}

export class ExportSerializationError extends Error {
    readonly code = 'EXPORT_SERIALIZATION_INTERRUPTED'
    readonly attempts: number
    readonly partialOutputDiscarded = true

    constructor(message: string, attempts: number) {
        super(message)
        this.name = 'ExportSerializationError'
        this.attempts = attempts
    }
}

export interface PortfolioExportRecoveryOptions {
    /** Maximum number of retry attempts after the initial serialization attempt. Defaults to 2. */
    maxRetries?: number
    /** Optional serializer override for testing or custom snapshot pipelines. */
    serialize?: (
        portfolio: Portfolio,
        history: RebalanceEvent[],
        format: 'json' | 'csv' | 'pdf',
    ) => Promise<string | Buffer>
}

export type PortfolioExportSnapshotOutcome =
    | { status: 'ok'; result: ExportResult; attempts: number }
    | { status: 'not_found'; attempts: number }
    | { status: 'unknown'; reason: string; attempts: number; partialOutputDiscarded: true }

export async function buildExportPdf(
    portfolio: Portfolio,
    history: RebalanceEvent[],
    prices?: Record<string, { price?: number }>
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ margin: 50 })
        const chunks: Buffer[] = []
        let ended = false
        let settled = false

        const fail = (err: unknown) => {
            if (settled) return
            settled = true
            chunks.length = 0
            reject(err instanceof Error ? err : new Error(String(err)))
        }

        doc.on('data', (chunk: Buffer) => {
            if (!settled) chunks.push(chunk)
        })
        doc.on('end', () => {
            ended = true
            if (settled) return
            settled = true
            resolve(Buffer.concat(chunks))
        })
        doc.on('close', () => {
            if (!ended && !settled) {
                fail(new ExportSerializationError('PDF stream closed before serialization completed', 1))
            }
        })
        doc.on('error', fail)

        const exportedAt = new Date().toISOString()

        doc.fontSize(18).text('Portfolio Export Report', { align: 'center' })
        doc.moveDown(0.5)
        doc.fontSize(10).text(`Portfolio ID: ${portfolio.id}`, { align: 'center' })
        doc.text(`Exported: ${exportedAt}`, { align: 'center' })
        doc.moveDown(1)

        doc.fontSize(14).text('Portfolio summary', { underline: true })
        doc.fontSize(10)
        doc.text(`User address: ${portfolio.userAddress}`)
        doc.text(`Created: ${portfolio.createdAt}`)
        doc.text(`Last rebalance: ${portfolio.lastRebalance}`)
        doc.text(`Threshold: ${portfolio.threshold}%`)
        if (portfolio.slippageTolerance != null) {
            doc.text(`Slippage tolerance: ${portfolio.slippageTolerance}%`)
        }
        if (portfolio.strategy) {
            doc.text(`Strategy: ${portfolio.strategy}`)
        }
        doc.moveDown(0.5)

        doc.text('Target allocations:')
        for (const [asset, pct] of Object.entries(portfolio.allocations || {})) {
            doc.text(`  ${asset}: ${pct}%`)
        }
        doc.moveDown(0.5)

        if (portfolio.balances && Object.keys(portfolio.balances).length > 0) {
            doc.text('Balances:')
            for (const [asset, bal] of Object.entries(portfolio.balances)) {
                const price = prices?.[asset]?.price
                const value = price != null ? bal * price : null
                doc.text(`  ${asset}: ${bal}${value != null ? ` (≈ $${value.toFixed(2)})` : ''}`)
            }
            doc.moveDown(0.5)
        }

        if (portfolio.totalValue != null) {
            doc.text(`Total value (at export): $${portfolio.totalValue.toFixed(2)}`)
        }
        doc.moveDown(1)

        doc.fontSize(14).text('Rebalance history (transaction history)', { underline: true })
        doc.fontSize(10)

        if (history.length === 0) {
            doc.text('No rebalance events recorded.')
        } else {
            const tableTop = doc.y
            const colWidths = [90, 100, 80, 50, 70]
            const headers = ['Date', 'Trigger', 'Trades', 'Status', 'Gas']
            doc.font('Helvetica-Bold')
            let x = 50
            headers.forEach((h, i) => {
                doc.text(h, x, tableTop, { width: colWidths[i] })
                x += colWidths[i]
            })
            doc.moveDown(0.3)
            doc.font('Helvetica')
            history.slice(0, 50).forEach((e) => {
                const y = doc.y
                if (y > 700) {
                    doc.addPage()
                }
                x = 50
                const row = [
                    e.timestamp.slice(0, 19),
                    (e.trigger || '').slice(0, 28),
                    String(e.trades),
                    e.status,
                    (e.gasUsed || '').slice(0, 14)
                ]
                row.forEach((cell, i) => {
                    doc.text(String(cell), x, doc.y, { width: colWidths[i] })
                    x += colWidths[i]
                })
                doc.moveDown(0.25)
            })
            if (history.length > 50) {
                doc.moveDown(0.3)
                doc.text(`… and ${history.length - 50} more events (full history in JSON/CSV export).`)
            }
        }

        doc.moveDown(1)
        doc.fontSize(9).text('This report was generated for GDPR data portability. Include portfolio ID and export timestamp when contacting support.', {
            align: 'center'
        })

        doc.end()
    })
}

export interface ExportResult {
    contentType: string
    filename: string
    body: string | Buffer
}

/** Caller identity for an export snapshot. */
export interface ExportPrincipal {
    address: string
    isAdmin?: boolean
}

export interface GetPortfolioExportOptions {
    /**
     * Internal trusted path used only by scheduled exports, which already
     * operate on a stored schedule's userAddress. Never set from HTTP input.
     */
    trusted?: boolean
}

const PORTFOLIO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

function validatePortfolioId(portfolioId: unknown): string {
    if (typeof portfolioId !== 'string' || portfolioId.trim().length === 0) {
        throw new AppError('Portfolio id is required', 400, 'validationError')
    }
    const trimmed = portfolioId.trim()
    if (!PORTFOLIO_ID_PATTERN.test(trimmed)) {
        throw new AppError('Malformed portfolio id', 400, 'validationError')
    }
    return trimmed
}

function normalizePrincipal(principal: unknown): ExportPrincipal {
    if (
        !principal ||
        typeof principal !== 'object' ||
        typeof (principal as ExportPrincipal).address !== 'string' ||
        (principal as ExportPrincipal).address.trim().length === 0
    ) {
        throw new AppError('Authentication required to export portfolio data', 401, 'unauthorized')
    }
    const p = principal as ExportPrincipal
    return { address: p.address.trim(), isAdmin: p.isAdmin === true }
}

function deepCopyPortfolio(portfolio: Portfolio): Portfolio {
    return {
        ...portfolio,
        allocations: portfolio.allocations ? { ...portfolio.allocations } : portfolio.allocations,
        balances: portfolio.balances ? { ...portfolio.balances } : portfolio.balances,
    }
}

function portfolioVersion(portfolio: Portfolio): string {
    const p = portfolio as unknown as Record<string, unknown>
    const version = p.version ?? p.updatedAt ?? p.lastRebalance
    return JSON.stringify([version, portfolio.allocations ?? null, portfolio.balances ?? null])
}

async function readConsistentSnapshot(
    portfolioId: string,
): Promise<{ portfolio: Portfolio; history: RebalanceEvent[] } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const first = await portfolioStorage.getPortfolio(portfolioId)
        if (!first) return null
        const snapshot = deepCopyPortfolio(first)
        const versionBefore = portfolioVersion(snapshot)

        const history = await rebalanceHistoryService.getRebalanceHistory(portfolioId, EXPORT_HISTORY_LIMIT)

        const latest = await portfolioStorage.getPortfolio(portfolioId)
        if (!latest) return null
        if (portfolioVersion(latest) === versionBefore) {
            return { portfolio: snapshot, history }
        }
    }
    throw new AppError(
        'Portfolio changed while the export snapshot was being captured; please retry',
        409,
        'conflict',
    )
}

async function serializePortfolioSnapshot(
    portfolio: Portfolio,
    history: RebalanceEvent[],
    format: 'json' | 'csv' | 'pdf',
): Promise<string | Buffer> {
    if (format === 'json') {
        const payload = buildExportJson(portfolio, history)
        return JSON.stringify(payload, null, 2)
    }

    if (format === 'csv') {
        return buildExportCsv(history)
    }

    let prices: Record<string, { price?: number }> = {}
    try {
        const reflector = new ReflectorService()
        const p = await reflector.getCurrentPrices()
        prices = p as Record<string, { price?: number }>
    } catch (err) {
        logger.warn('Export PDF: could not fetch prices', { error: err })
    }
    return buildExportPdf(portfolio, history, prices)
}

function contentTypeForFormat(format: 'json' | 'csv' | 'pdf'): string {
    if (format === 'json') return 'application/json; charset=utf-8'
    if (format === 'csv') return 'text/csv; charset=utf-8'
    return 'application/pdf'
}

function isCompleteSerializedBody(body: string | Buffer, format: 'json' | 'csv' | 'pdf'): boolean {
    if (typeof body === 'string') {
        if (body.length === 0) return false
        if (format === 'json') {
            try {
                JSON.parse(body)
                return true
            } catch {
                return false
            }
        }
        return body.endsWith('\n')
    }
    if (body.length === 0) return false
    if (format === 'pdf') {
        return body.subarray(0, 5).toString('ascii') === '%PDF-'
    }
    return true
}

/**
 * Safely recovers a portfolio export snapshot using bounded retries when
 * serialization is interrupted mid-file. Any partial output is discarded
 * between attempts, and if all attempts fail an explicit `unknown` outcome is
 * returned so callers never commit or deliver a truncated snapshot.
 */
export async function recoverPortfolioExportSnapshot(
    portfolioId: string,
    format: 'json' | 'csv' | 'pdf',
    options: PortfolioExportRecoveryOptions = {},
): Promise<PortfolioExportSnapshotOutcome> {
    if (format !== 'json' && format !== 'csv' && format !== 'pdf') {
        return { status: 'not_found', attempts: 0 }
    }

    const portfolio = await portfolioStorage.getPortfolio(portfolioId)
    if (!portfolio) return { status: 'not_found', attempts: 0 }

export async function getPortfolioExport(
    portfolioId: string,
    format: 'json' | 'csv' | 'pdf',
    principal?: ExportPrincipal,
    options: GetPortfolioExportOptions = {},
): Promise<ExportResult | null> {
    const id = validatePortfolioId(portfolioId)

    const trusted = options.trusted === true
    const actor = trusted ? null : normalizePrincipal(principal)

    const snapshot = await readConsistentSnapshot(id)
    if (!snapshot) return null
    const { portfolio, history } = snapshot

    if (actor) {
        const owner = typeof portfolio.userAddress === 'string' ? portfolio.userAddress.trim() : ''
        const isOwner = owner.length > 0 && owner === actor.address
        if (!isOwner && !actor.isAdmin) {
            // Do not reveal whether the portfolio exists or any of its contents.
            throw new AppError('Not authorized to export this portfolio', 403, 'forbidden')
        }
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const safeId = portfolioId.slice(0, 8)
    const maxRetries = Math.max(0, options.maxRetries ?? 2)
    const maxAttempts = maxRetries + 1
    const serialize = options.serialize ?? serializePortfolioSnapshot

    let lastReason = 'Serialization interrupted'

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const body = await serialize(portfolio, history, format)
            if (!isCompleteSerializedBody(body, format)) {
                throw new ExportSerializationError(
                    `Incomplete ${format.toUpperCase()} export snapshot produced on attempt ${attempt}`,
                    attempt,
                )
            }
            return {
                status: 'ok',
                attempts: attempt,
                result: {
                    contentType: contentTypeForFormat(format),
                    filename: `portfolio-${safeId}-export-${timestamp}.${format}`,
                    body,
                },
            }
        } catch (err) {
            lastReason = err instanceof Error ? err.message : String(err)
            logger.warn('[EXPORT] Snapshot serialization interrupted; discarding partial output', {
                portfolioId,
                format,
                attempt,
                maxAttempts,
                error: lastReason,
            })
        }
    }

    return {
        status: 'unknown',
        reason: lastReason,
        attempts: maxAttempts,
        partialOutputDiscarded: true,
    }
}

export async function getPortfolioExport(
    portfolioId: string,
    format: 'json' | 'csv' | 'pdf',
    options?: PortfolioExportRecoveryOptions,
): Promise<ExportResult | null> {
    const outcome = await recoverPortfolioExportSnapshot(portfolioId, format, options)
    if (outcome.status === 'not_found') return null
    if (outcome.status === 'unknown') {
        throw new ExportSerializationError(outcome.reason, outcome.attempts)
    }
    return outcome.result
}

/** Convenience wrapper that always requires an explicit principal. */
export async function getPortfolioExportForPrincipal(
    portfolioId: string,
    format: 'json' | 'csv' | 'pdf',
    principal: ExportPrincipal,
): Promise<ExportResult | null> {
    return getPortfolioExport(portfolioId, format, principal)
}

// ── recurring scheduled exports (#1411) ──────────────────────────────────────

export interface SetExportScheduleInput {
    portfolioId: string
    userAddress: string
    emailAddress: string
    frequency?: ExportScheduleFrequency
    enabled?: boolean
    /** First delivery time; defaults to one period from now. */
    firstRunAt?: string
}

export interface ScheduledExportRunResult {
    portfolioId: string
    status: 'sent' | 'skipped' | 'failed'
    reason?: string
    filename?: string
    emailedTo?: string
}


export function setExportSchedule(input: SetExportScheduleInput): ExportSchedule {
    const schedule = dbUpsertExportSchedule({
        portfolioId: input.portfolioId,
        userAddress: input.userAddress,
        emailAddress: input.emailAddress,
        frequency: input.frequency ?? 'weekly',
        format: 'csv',
        enabled: input.enabled,
        nextRunAt: input.firstRunAt,
    })

    logger.info('[EXPORT-SCHEDULE] Schedule saved', {
        portfolioId: schedule.portfolioId,
        frequency: schedule.frequency,
        enabled: schedule.enabled,
        nextRunAt: schedule.nextRunAt,
    })

    return schedule
}

export function getExportSchedule(portfolioId: string): ExportSchedule | undefined {
    return dbGetExportSchedule(portfolioId)
}

export function listExportSchedulesForUser(userAddress: string): ExportSchedule[] {
    return dbListExportSchedulesForUser(userAddress)
}

export function deleteExportSchedule(portfolioId: string): boolean {
    return dbDeleteExportSchedule(portfolioId)
}

export function listDueExportSchedules(asOf?: string): ExportSchedule[] {
    return dbListDueExportSchedules(asOf)
}


export async function runScheduledExport(
    schedule: ExportSchedule,
    recoveryOptions?: PortfolioExportRecoveryOptions,
): Promise<ScheduledExportRunResult> {
    try {
        const outcome = await recoverPortfolioExportSnapshot(
            schedule.portfolioId,
            schedule.format,
            recoveryOptions,
            { trusted: true },
        )

        if (outcome.status === 'not_found') {
            // The portfolio is gone — disable rather than fail on every tick.
            dbUpsertExportSchedule({
                portfolioId: schedule.portfolioId,
                userAddress: schedule.userAddress,
                emailAddress: schedule.emailAddress,
                frequency: schedule.frequency,
                format: schedule.format,
                enabled: false,
                nextRunAt: schedule.nextRunAt,
            })
            dbRecordExportScheduleRun(schedule.portfolioId, {
                status: 'failed',
                error: 'portfolio_not_found',
                nextRunAt: schedule.nextRunAt,
            })
            logger.warn('[EXPORT-SCHEDULE] Portfolio not found — schedule disabled', {
                portfolioId: schedule.portfolioId,
            })
            return { portfolioId: schedule.portfolioId, status: 'skipped', reason: 'portfolio_not_found' }
        }

        if (outcome.status === 'unknown') {
            const reason = `export_snapshot_unknown: ${outcome.reason}`
            dbRecordExportScheduleRun(schedule.portfolioId, {
                status: 'failed',
                error: reason,
                nextRunAt: nextRunFor(schedule.frequency),
            })
            logger.error('[EXPORT-SCHEDULE] Snapshot in unknown state after bounded retries — email skipped', {
                portfolioId: schedule.portfolioId,
                attempts: outcome.attempts,
                error: outcome.reason,
            })
            return { portfolioId: schedule.portfolioId, status: 'failed', reason }
        }

        const result = outcome.result

        const body = typeof result.body === 'string' ? result.body : result.body.toString('utf8')

        // Imported lazily: the notification service pulls in the database and
        // SMTP stack, which the on-demand export paths have no need to load.
        const { notificationService } = await import('./notificationService.js')

        await notificationService.sendEmailWithAttachment({
            to: schedule.emailAddress,
            subject: `[Stellar Portfolio] Your ${schedule.frequency} portfolio export`,
            text: buildScheduledExportText(schedule, result.filename),
            html: buildScheduledExportHtml(schedule, result.filename),
            attachments: [
                {
                    filename: result.filename,
                    content: body,
                    contentType: result.contentType,
                },
            ],
        })

        dbRecordExportScheduleRun(schedule.portfolioId, {
            status: 'success',
            nextRunAt: nextRunFor(schedule.frequency),
        })

        logger.info('[EXPORT-SCHEDULE] Export emailed', {
            portfolioId: schedule.portfolioId,
            filename: result.filename,
        })

        return {
            portfolioId: schedule.portfolioId,
            status: 'sent',
            filename: result.filename,
            emailedTo: schedule.emailAddress,
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        dbRecordExportScheduleRun(schedule.portfolioId, {
            status: 'failed',
            error: message,
            nextRunAt: nextRunFor(schedule.frequency),
        })
        logger.error('[EXPORT-SCHEDULE] Export run failed', {
            portfolioId: schedule.portfolioId,
            error: message,
        })
        return { portfolioId: schedule.portfolioId, status: 'failed', reason: message }
    }
}

/** Run every schedule that is currently due. */
export async function runDueExportSchedules(
    asOf?: string,
): Promise<ScheduledExportRunResult[]> {
    const due = listDueExportSchedules(asOf)
    if (due.length === 0) return []

    logger.info('[EXPORT-SCHEDULE] Processing due schedules', { count: due.length })

    const results: ScheduledExportRunResult[] = []
    for (const schedule of due) {
        results.push(await runScheduledExport(schedule))
    }
    return results
}

function nextRunFor(_frequency: ExportScheduleFrequency): string {
    return new Date(Date.now() + WEEK_MS).toISOString()
}

function buildScheduledExportText(schedule: ExportSchedule, filename: string): string {
    return `
Your ${schedule.frequency} portfolio export is attached.

Portfolio: ${schedule.portfolioId}
File: ${filename}
Generated: ${new Date().toISOString()}

To change or stop these emails, update the export schedule for this portfolio in the app.

---
Stellar Portfolio Rebalancer
    `.trim()
}

function buildScheduledExportHtml(schedule: ExportSchedule, filename: string): string {
    return `
<!DOCTYPE html>
<html>
  <body style="font-family: system-ui, sans-serif; color: #111;">
    <h2 style="margin-bottom: 4px;">Your ${schedule.frequency} portfolio export</h2>
    <p style="color: #555; margin-top: 0;">The CSV is attached to this email.</p>
    <table style="border-collapse: collapse; font-size: 14px;">
      <tr><td style="padding: 4px 12px 4px 0; color: #555;">Portfolio</td><td>${schedule.portfolioId}</td></tr>
      <tr><td style="padding: 4px 12px 4px 0; color: #555;">File</td><td>${filename}</td></tr>
      <tr><td style="padding: 4px 12px 4px 0; color: #555;">Generated</td><td>${new Date().toISOString()}</td></tr>
    </table>
    <p style="color: #777; font-size: 12px;">
      To change or stop these emails, update the export schedule for this portfolio in the app.
    </p>
  </body>
</html>
    `.trim()
}

export interface RebalanceHistoryExportJsonPayload {
    exportedAt: string
    portfolioId: string
    filters: { from: string | null; to: string | null }
    count: number
    meta: { format: 'json'; purpose: 'rebalance history export' }
    history: RebalanceEvent[]
}

export function buildRebalanceHistoryExportJson(
    portfolioId: string,
    filters: { from?: string; to?: string },
    history: RebalanceEvent[],
): RebalanceHistoryExportJsonPayload {
    return {
        exportedAt: new Date().toISOString(),
        portfolioId,
        filters: { from: filters.from ?? null, to: filters.to ?? null },
        count: history.length,
        meta: { format: 'json', purpose: 'rebalance history export' },
        history,
    }
}

export function buildRebalanceHistoryExportCsv(history: RebalanceEvent[]): string {
    const headers = [
        'id', 'portfolioId', 'timestamp', 'trigger', 'trades', 'gasUsed', 'status',
        'isAutomatic', 'eventSource', 'onChainTxHash', 'fromAsset', 'toAsset', 'amount',
        'feePaid', 'slippageBps', 'gasFeeXlm', 'gasFeeUsd', 'tradeLegs',
    ]
    const rows = history.map((e) => [
        e.id,
        e.portfolioId,
        e.timestamp,
        e.trigger,
        e.trades,
        e.gasUsed,
        e.status,
        e.isAutomatic ? 'true' : 'false',
        e.eventSource ?? '',
        e.onChainTxHash ?? '',
        e.details?.fromAsset ?? '',
        e.details?.toAsset ?? '',
        e.details?.amount ?? '',
        e.feePaid ?? '',
        e.slippageBps ?? '',
        e.details?.gasFeeXlm ?? '',
        e.details?.gasFeeUsd ?? '',
        e.details?.gasBreakdown ? JSON.stringify(e.details.gasBreakdown) : '',
    ])
    const head = headers.join(',')
    const body = rows.map((r) => r.map(csvEscape).join(',')).join('\n')
    return `${head}\n${body}\n`
}

export async function getRebalanceHistoryExport(
    portfolioId: string,
    format: 'json' | 'csv',
    filters: { from?: string; to?: string } = {},
): Promise<ExportResult | null> {
    const portfolio = await portfolioStorage.getPortfolio(portfolioId)
    if (!portfolio) return null

    const history = await rebalanceHistoryService.getRebalanceHistoryForExport(portfolioId, filters)
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const safeId = portfolioId.slice(0, 8)

    if (format === 'json') {
        const payload = buildRebalanceHistoryExportJson(portfolioId, filters, history)
        return {
            contentType: 'application/json; charset=utf-8',
            filename: `portfolio-${safeId}-rebalance-history-${timestamp}.json`,
            body: JSON.stringify(payload, null, 2),
        }
    }

    return {
        contentType: 'text/csv; charset=utf-8',
        filename: `portfolio-${safeId}-rebalance-history-${timestamp}.csv`,
        body: buildRebalanceHistoryExportCsv(history),
    }
}
