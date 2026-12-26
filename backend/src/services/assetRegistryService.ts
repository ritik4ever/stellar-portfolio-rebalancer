import { databaseService } from './databaseService.js'
import { issuerMetadataService } from './issuerMetadataService.js'
import {
    AssetRegistryConflictError,
    parseAssetCreatePayload
} from './assetRegistryValidation.js'
import { logger } from '../utils/logger.js'
import { getFeatureFlags } from '../config/featureFlags.js'

const STALE_POLICY_MS = 24 * 60 * 60 * 1000 // 24 hours
const QUARANTINE_POLICY_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const DEFAULT_RECONCILE_MAX_ATTEMPTS = 3
const MAX_RECONCILE_ATTEMPTS = 5
const DEFAULT_RECONCILE_RETRY_DELAY_MS = 25
const DEFAULT_SOURCE_TIMEOUT_MS = 10_000

export type AssetVerificationStatus = 'pending' | 'verified' | 'rejected'

export type AssetReconciliationState =
    | 'reconciled'
    | 'delisted'
    | 'disabled'
    | 'quarantined'
    | 'unknown'
    | 'failed'

export type AssetReconciliationReason =
    | 'FRESH'
    | 'REFRESHED'
    | 'ALREADY_COMMITTED'
    | 'ASSET_DELISTED'
    | 'ASSET_DISABLED'
    | 'ASSET_QUARANTINED'
    | 'SOURCE_NOT_LISTED'
    | 'SOURCE_ERROR'
    | 'SOURCE_TIMEOUT'
    | 'READ_ERROR'
    | 'WRITE_OUTCOME_UNKNOWN'

export interface AssetRecord {
    symbol: string
    name: string
    contractAddress?: string
    issuerAccount?: string
    coingeckoId?: string
    issuerMetadata?: any
    enabled: boolean
    lastRefreshedAt?: string
    isQuarantined: boolean
    stale: boolean
   
    verificationStatus: AssetVerificationStatus
    verificationNotes?: string
    submittedBy?: string
    reviewedBy?: string
    reviewedAt?: string
    reconciliationState?: AssetReconciliationState
}

export interface AssetReconciliationResult {
    symbol: string
    state: AssetReconciliationState
    reason: AssetReconciliationReason
    refreshed: boolean
    wrote: boolean
    alreadyCommitted?: boolean
    attempts: number
    retryable: boolean
    asset?: AssetRecord
    error?: string
}

export interface ReconcileAssetOptions {
    /** Maximum attempts for transient read/source failures (clamped to 1..5, default 3). */
    maxAttempts?: number
    /** Base delay in ms between retry attempts using linear backoff (default 25ms). */
    retryDelayMs?: number
    /** Per-attempt upstream source request timeout in ms (default 10000ms). */
    timeoutMs?: number
    /** Injectable sleep function for deterministic tests. */
    sleep?: (ms: number) => Promise<void>
    /** Tracks symbols whose write already committed during this reconciliation pass. */
    committedSymbols?: Set<string>
    /** Injectable fetch implementation for tests or custom transports. */
    fetchFn?: typeof fetch
    /** Injectable clock returning epoch milliseconds. */
    now?: () => number
}

export interface ReconcilePortfolioAssetsOptions extends ReconcileAssetOptions {
    /** When true, attempts bounded upstream refresh for stale or quarantined assets. */
    refreshStale?: boolean
}

export interface PortfolioAssetReconciliationResult {
    status: 'reconciled' | 'degraded' | 'unknown'
    safeToTrade: boolean
    assets: Record<string, AssetReconciliationResult>
    activeSymbols: string[]
    delistedSymbols: string[]
    disabledSymbols: string[]
    quarantinedSymbols: string[]
    unknownSymbols: string[]
    failedSymbols: string[]
    reconciledAt: string
}

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

export interface AssetQueryOptions {
    enabledOnly?: boolean
    search?: string
    issuer?: string
    sortBy?: 'symbol' | 'name' | 'enabled'
    order?: 'asc' | 'desc'
    page?: number
    limit?: number
}

export interface AssetQueryResult {
    assets: AssetRecord[]
    page: number
    limit: number
    total: number
}


export class AssetVerificationError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'AssetVerificationError'
    }
}

class SourceFetchError extends Error {
    readonly reason: AssetReconciliationReason
    readonly retryable: boolean

    constructor(message: string, reason: AssetReconciliationReason, retryable: boolean) {
        super(message)
        this.name = 'SourceFetchError'
        this.reason = reason
        this.retryable = retryable
    }
}

function normalizeSymbol(symbol: string): string {
    return symbol.trim().toUpperCase()
}

function clampMaxAttempts(value?: number): number {
    if (value === undefined || !Number.isFinite(value)) return DEFAULT_RECONCILE_MAX_ATTEMPTS
    return Math.min(MAX_RECONCILE_ATTEMPTS, Math.max(1, Math.trunc(value)))
}

function normalizeRetryDelayMs(value?: number): number {
    if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_RECONCILE_RETRY_DELAY_MS
    return Math.trunc(value)
}

function defaultSleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise(resolve => setTimeout(resolve, ms))
}

function isRetryableHttpStatus(status: number): boolean {
    return status === 429 || status >= 500
}

function classifySourceError(error: unknown): {
    reason: AssetReconciliationReason
    retryable: boolean
    message: string
} {
    if (error instanceof SourceFetchError) {
        return {
            reason: error.reason,
            retryable: error.retryable,
            message: error.message
        }
    }
    const isAbort = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
    if (isAbort) {
        return {
            reason: 'SOURCE_TIMEOUT',
            retryable: true,
            message: error.message || 'Upstream source request timed out'
        }
    }
    return {
        reason: 'SOURCE_ERROR',
        retryable: true,
        message: error instanceof Error ? error.message : String(error)
    }
}

type ReadAssetOutcome =
    | { outcome: 'found'; asset: any; attempts: number }
    | { outcome: 'delisted'; attempts: number }
    | { outcome: 'unknown'; attempts: number; error: string }

async function readAssetWithBoundedRetry(
    symbol: string,
    maxAttempts: number,
    retryDelayMs: number,
    sleep: (ms: number) => Promise<void>
): Promise<ReadAssetOutcome> {
    let lastError = 'Unknown registry read error'

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const asset = databaseService.getAssetBySymbol(symbol)
            if (!asset) {
                return { outcome: 'delisted', attempts: attempt }
            }
            return { outcome: 'found', asset, attempts: attempt }
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error)
            logger.warn('[ASSET-REGISTRY] Transient error reading asset during reconciliation', {
                symbol,
                attempt,
                maxAttempts,
                error: lastError
            })
            if (attempt < maxAttempts) {
                await sleep(retryDelayMs * attempt)
            }
        }
    }

    return { outcome: 'unknown', attempts: maxAttempts, error: lastError }
}

type CommitFreshnessOutcome =
    | { outcome: 'committed'; wrote: true; alreadyCommitted: false; asset: any }
    | { outcome: 'already_committed'; wrote: boolean; alreadyCommitted: true; asset: any }
    | { outcome: 'delisted'; wrote: false }
    | { outcome: 'unknown'; wrote: false; error: string }

/**
 * Commit a freshness or quarantine update without duplicating committed writes
 * or recreating a concurrently delisted asset.
 *
 * If the write throws ambiguously, the row is re-read once to confirm whether
 * the write landed instead of blindly retrying the mutation.
 */
function commitFreshnessSafely(
    symbol: string,
    targetLastRefreshedAt: string,
    targetQuarantined: boolean,
    previousAsset: any | undefined,
    committedSymbols: Set<string>
): CommitFreshnessOutcome {
    if (committedSymbols.has(symbol)) {
        return {
            outcome: 'already_committed',
            wrote: false,
            alreadyCommitted: true,
            asset: previousAsset
        }
    }

    let latest: any
    try {
        latest = databaseService.getAssetBySymbol(symbol)
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        logger.error('[ASSET-REGISTRY] Unable to verify asset existence before write', {
            symbol,
            error: errorMsg
        })
        return { outcome: 'unknown', wrote: false, error: errorMsg }
    }

    if (!latest) {
        return { outcome: 'delisted', wrote: false }
    }

    // Avoid redundant writes when the asset is already in the target state.
    if (
        (targetQuarantined && latest.isQuarantined === true)
        || (!targetQuarantined && latest.isQuarantined === false && latest.lastRefreshedAt === targetLastRefreshedAt)
    ) {
        committedSymbols.add(symbol)
        return {
            outcome: 'already_committed',
            wrote: false,
            alreadyCommitted: true,
            asset: latest
        }
    }

    try {
        const updated = databaseService.setAssetFreshness(symbol, targetLastRefreshedAt, targetQuarantined)
        if (!updated) {
            return { outcome: 'delisted', wrote: false }
        }
        committedSymbols.add(symbol)
        return {
            outcome: 'committed',
            wrote: true,
            alreadyCommitted: false,
            asset: {
                ...latest,
                lastRefreshedAt: targetLastRefreshedAt,
                isQuarantined: targetQuarantined
            }
        }
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        logger.error('[ASSET-REGISTRY] Freshness write failed ambiguously; checking committed state once', {
            symbol,
            targetQuarantined,
            error: errorMsg
        })

        // Re-read once to determine whether the ambiguous write actually committed.
        // Never blindly retry the write.
        try {
            const rechecked = databaseService.getAssetBySymbol(symbol)
            if (!rechecked) {
                return { outcome: 'delisted', wrote: false }
            }
            if (
                rechecked.isQuarantined === targetQuarantined
                && (targetQuarantined || rechecked.lastRefreshedAt === targetLastRefreshedAt)
            ) {
                committedSymbols.add(symbol)
                return {
                    outcome: 'already_committed',
                    wrote: true,
                    alreadyCommitted: true,
                    asset: rechecked
                }
            }
        } catch {
            // Fall through to explicit unknown state.
        }

        return { outcome: 'unknown', wrote: false, error: errorMsg }
    }
}

function toAssetRecord(
    asset: any,
    stale: boolean,
    isQuarantined: boolean,
    reconciliationState?: AssetReconciliationState
): AssetRecord {
    const record: AssetRecord = {
        symbol: asset.symbol,
        name: asset.name,
        contractAddress: asset.contractAddress,
        issuerAccount: asset.issuerAccount,
        coingeckoId: asset.coingeckoId,
        issuerMetadata: asset.issuerMetadata,
        enabled: asset.enabled,
        lastRefreshedAt: asset.lastRefreshedAt,
        isQuarantined,
        stale,
        verificationStatus: asset.verificationStatus ?? 'verified',
        verificationNotes: asset.verificationNotes,
        submittedBy: asset.submittedBy,
        reviewedBy: asset.reviewedBy,
        reviewedAt: asset.reviewedAt
    }
    if (reconciliationState !== undefined) {
        record.reconciliationState = reconciliationState
    }
    return record
}

export const assetRegistryService = {
    isAssetStale(lastRefreshedAt?: string): boolean {
        if (!lastRefreshedAt) return true
        const elapsed = Date.now() - new Date(lastRefreshedAt).getTime()
        return elapsed > STALE_POLICY_MS
    },

    isAssetQuarantineExpired(lastRefreshedAt?: string): boolean {
        if (!lastRefreshedAt) return true
        const elapsed = Date.now() - new Date(lastRefreshedAt).getTime()
        return elapsed > QUARANTINE_POLICY_MS
    },

    checkAndApplyAutoQuarantine(asset: any): AssetRecord {
        const stale = this.isAssetStale(asset.lastRefreshedAt)
        let isQuarantined = asset.isQuarantined
        let reconciliationState: AssetReconciliationState | undefined

        if (!isQuarantined && this.isAssetQuarantineExpired(asset.lastRefreshedAt)) {
            logger.warn(`[QUARANTINE] Asset ${asset.symbol} has not been refreshed since ${asset.lastRefreshedAt ?? 'never'}. Automatically quarantining.`)
            try {
                const updated = databaseService.setAssetFreshness(
                    asset.symbol,
                    asset.lastRefreshedAt ?? new Date(0).toISOString(),
                    true
                )
                if (updated) {
                    isQuarantined = true
                    reconciliationState = 'quarantined'
                } else {
                    logger.warn(`[QUARANTINE] Asset ${asset.symbol} was delisted before auto-quarantine could commit.`)
                    reconciliationState = 'delisted'
                }
            } catch (error) {
                logger.error(`[QUARANTINE] Failed to auto-quarantine ${asset.symbol}; leaving reconciliation state unknown.`, {
                    symbol: asset.symbol,
                    error: error instanceof Error ? error.message : String(error)
                })
                reconciliationState = 'unknown'
            }
        }

        return toAssetRecord(asset, stale, isQuarantined, reconciliationState)
    },

    list(enabledOnly: boolean = true): AssetRecord[] {
        const rawAssets = databaseService.listAssets(false)
        const mapped = rawAssets.map(a => this.checkAndApplyAutoQuarantine(a))
        
        if (enabledOnly) {
            return mapped.filter(a =>
                a.enabled
                && !a.isQuarantined
                && a.reconciliationState !== 'delisted'
                && a.reconciliationState !== 'unknown'
            )
        }
        return mapped
    },

   
    query(options: AssetQueryOptions = {}): AssetQueryResult {
        const {
            enabledOnly = true,
            search,
            issuer,
            sortBy = 'symbol',
            order = 'asc',
            page = 1,
            limit = DEFAULT_PAGE_SIZE
        } = options

        let assets = this.list(enabledOnly)

        const term = search?.trim().toUpperCase()
        if (term) {
            assets = assets.filter(asset =>
                asset.symbol.includes(term) || asset.name.toUpperCase().includes(term)
            )
        }

        const issuerTerm = issuer?.trim().toUpperCase()
        if (issuerTerm) {
            assets = assets.filter(asset =>
                (asset.issuerAccount ?? '').toUpperCase().includes(issuerTerm)
            )
        }

        const direction = order === 'desc' ? -1 : 1
        const sorted = [...assets].sort((a, b) => {
            let cmp: number
            if (sortBy === 'name') cmp = a.name.localeCompare(b.name)
            else if (sortBy === 'enabled') cmp = Number(a.enabled) - Number(b.enabled)
            else cmp = a.symbol.localeCompare(b.symbol)
            return cmp * direction
        })

        const total = sorted.length
        const safePage = Math.max(1, Math.trunc(page) || 1)
        const safeLimit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(limit) || DEFAULT_PAGE_SIZE))
        const start = (safePage - 1) * safeLimit

        return {
            assets: sorted.slice(start, start + safeLimit),
            page: safePage,
            limit: safeLimit,
            total
        }
    },

    getBySymbol(symbol: string): AssetRecord | undefined {
        const asset = databaseService.getAssetBySymbol(symbol)
        if (!asset) return undefined
        return this.checkAndApplyAutoQuarantine(asset)
    },

    getSymbols(enabledOnly: boolean = true): string[] {
        return this.list(enabledOnly).map(a => a.symbol)
    },

    getCoingeckoIdMap(): Record<string, string> {
        const assets = this.list(true)
        const map: Record<string, string> = {}
        for (const a of assets) {
            if (a.coingeckoId) map[a.symbol] = a.coingeckoId
        }
        return map
    },

    async add(
        symbol: unknown,
        name: unknown,
        options: {
            contractAddress?: unknown
            issuerAccount?: unknown
            coingeckoId?: unknown
        } = {}
    ): Promise<void> {
        const parsed = parseAssetCreatePayload(symbol, name, options)
        if (databaseService.getAssetBySymbol(parsed.symbol)) {
            throw new AssetRegistryConflictError(`An asset with symbol ${parsed.symbol} already exists`)
        }
        const flags = getFeatureFlags()
        const metadata = (flags.enableIssuerMetadata && parsed.issuerAccount)
            ? await issuerMetadataService.getMetadata(parsed.issuerAccount)
            : undefined;
        databaseService.addAsset(parsed.symbol, parsed.name, {
            contractAddress: parsed.contractAddress,
            issuerAccount: parsed.issuerAccount,
            coingeckoId: parsed.coingeckoId,
            issuerMetadata: metadata
        })
    },

    
    async submitForVerification(
        symbol: unknown,
        name: unknown,
        options: {
            contractAddress?: unknown
            issuerAccount?: unknown
            coingeckoId?: unknown
            submittedBy?: string
        } = {}
    ): Promise<AssetRecord> {
        const parsed = parseAssetCreatePayload(symbol, name, options)
        if (databaseService.getAssetBySymbol(parsed.symbol)) {
            throw new AssetRegistryConflictError(`An asset with symbol ${parsed.symbol} already exists`)
        }

        const flags = getFeatureFlags()
        const metadata = (flags.enableIssuerMetadata && parsed.issuerAccount)
            ? await issuerMetadataService.getMetadata(parsed.issuerAccount)
            : undefined

        databaseService.addAsset(parsed.symbol, parsed.name, {
            contractAddress: parsed.contractAddress,
            issuerAccount: parsed.issuerAccount,
            coingeckoId: parsed.coingeckoId,
            issuerMetadata: metadata,
            verificationStatus: 'pending',
            submittedBy: options.submittedBy
        })

        logger.info('[ASSET-REGISTRY] Unlisted asset submitted for verification', {
            symbol: parsed.symbol,
            issuerAccount: parsed.issuerAccount,
            submittedBy: options.submittedBy
        })

        return this.getBySymbol(parsed.symbol)!
    },

    /** Assets awaiting an admin decision, oldest submission first. */
    listPendingVerifications(): AssetRecord[] {
        return databaseService
            .listAssetsByVerificationStatus('pending')
            .map(a => this.checkAndApplyAutoQuarantine(a))
    },

    
    approveVerification(symbol: string, reviewedBy: string, notes?: string): AssetRecord {
        const asset = this.requirePending(symbol, 'approved')
        databaseService.setAssetVerification(asset.symbol, 'verified', { reviewedBy, notes })
        logger.info('[ASSET-REGISTRY] Asset issuer verified', { symbol: asset.symbol, reviewedBy })
        return this.getBySymbol(asset.symbol)!
    },

   
    rejectVerification(symbol: string, reviewedBy: string, notes?: string): AssetRecord {
        const asset = this.requirePending(symbol, 'rejected')
        databaseService.setAssetVerification(asset.symbol, 'rejected', { reviewedBy, notes })
        logger.warn('[ASSET-REGISTRY] Asset issuer rejected', { symbol: asset.symbol, reviewedBy, notes })
        return this.getBySymbol(asset.symbol)!
    },

    requirePending(symbol: string, decision: string): AssetRecord {
        const asset = this.getBySymbol(symbol)
        if (!asset) {
            throw new AssetVerificationError(`Asset ${symbol.toUpperCase()} not found`)
        }
        if (asset.verificationStatus !== 'pending') {
            throw new AssetVerificationError(
                `Asset ${asset.symbol} cannot be ${decision}: it is already ${asset.verificationStatus}`
            )
        }
        return asset
    },

    remove(symbol: string): boolean {
        return databaseService.removeAsset(symbol)
    },

    setEnabled(symbol: string, enabled: boolean): boolean {
        return databaseService.setAssetEnabled(symbol, enabled)
    },

    setQuarantined(symbol: string, quarantined: boolean): boolean {
        return databaseService.setAssetQuarantined(symbol, quarantined)
    },

    /**
     * Reconcile a single asset's upstream source with bounded retries,
     * mid-flight delist detection, and duplicate-write prevention.
     *
     * Never recreates a delisted asset and never blindly retries an ambiguous
     * persistence failure (returning explicit `state: 'unknown'` instead).
     */
    async reconcileAssetSource(
        symbol: string,
        options: ReconcileAssetOptions = {}
    ): Promise<AssetReconciliationResult> {
        const sym = normalizeSymbol(symbol)
        const maxAttempts = clampMaxAttempts(options.maxAttempts)
        const retryDelayMs = normalizeRetryDelayMs(options.retryDelayMs)
        const timeoutMs = options.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS
        const sleep = options.sleep ?? defaultSleep
        const fetchFn = options.fetchFn ?? fetch
        const now = options.now ?? Date.now
        const committedSymbols = options.committedSymbols ?? new Set<string>()

        if (!sym) {
            return {
                symbol: '',
                state: 'delisted',
                reason: 'ASSET_DELISTED',
                refreshed: false,
                wrote: false,
                attempts: 0,
                retryable: false,
                error: 'Asset symbol is empty'
            }
        }

        if (committedSymbols.has(sym)) {
            const existing = await readAssetWithBoundedRetry(sym, 1, 0, sleep)
            if (existing.outcome === 'delisted') {
                return {
                    symbol: sym,
                    state: 'delisted',
                    reason: 'ASSET_DELISTED',
                    refreshed: false,
                    wrote: false,
                    attempts: 0,
                    retryable: false
                }
            }
            if (existing.outcome === 'unknown') {
                return {
                    symbol: sym,
                    state: 'unknown',
                    reason: 'READ_ERROR',
                    refreshed: false,
                    wrote: false,
                    attempts: existing.attempts,
                    retryable: false,
                    error: existing.error
                }
            }
            const record = toAssetRecord(
                existing.asset,
                this.isAssetStale(existing.asset.lastRefreshedAt),
                existing.asset.isQuarantined,
                existing.asset.isQuarantined ? 'quarantined' : 'reconciled'
            )
            return {
                symbol: sym,
                state: existing.asset.isQuarantined ? 'quarantined' : 'reconciled',
                reason: 'ALREADY_COMMITTED',
                refreshed: !existing.asset.isQuarantined,
                wrote: false,
                alreadyCommitted: true,
                attempts: 0,
                retryable: false,
                asset: record
            }
        }

        let lastAsset: any
        let totalAttempts = 0
        let lastFailure: {
            reason: AssetReconciliationReason
            retryable: boolean
            message: string
        } = {
            reason: 'SOURCE_ERROR',
            retryable: false,
            message: 'Unknown reconciliation failure'
        }

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const readResult = await readAssetWithBoundedRetry(sym, maxAttempts - attempt + 1, retryDelayMs, sleep)
            if (readResult.outcome === 'delisted') {
                if (attempt === 1) {
                    logger.error(`[ASSET-REGISTRY] Cannot refresh non-existent asset: ${sym}`)
                } else {
                    logger.warn(`[ASSET-REGISTRY] Asset ${sym} was delisted during retry attempt ${attempt}; stopping reconciliation.`)
                }
                return {
                    symbol: sym,
                    state: 'delisted',
                    reason: 'ASSET_DELISTED',
                    refreshed: false,
                    wrote: false,
                    attempts: totalAttempts,
                    retryable: false
                }
            }
            if (readResult.outcome === 'unknown') {
                return {
                    symbol: sym,
                    state: 'unknown',
                    reason: 'READ_ERROR',
                    refreshed: false,
                    wrote: false,
                    attempts: totalAttempts + readResult.attempts,
                    retryable: false,
                    error: readResult.error
                }
            }

            const asset = readResult.asset
            lastAsset = asset
            totalAttempts = attempt

            try {
                logger.info(`[ASSET-REGISTRY] Refreshing source for asset: ${sym}`, {
                    attempt,
                    maxAttempts
                })

                if (asset.coingeckoId) {
                    const apiKey = process.env.COINGECKO_API_KEY || ''
                    const baseUrl = apiKey && apiKey.trim()
                        ? 'https://pro-api.coingecko.com/api/v3'
                        : 'https://api.coingecko.com/api/v3'
                    
                    const headers: Record<string, string> = {
                        'Accept': 'application/json',
                        'User-Agent': 'StellarPortfolioRebalancer/1.0'
                    }
                    if (apiKey && apiKey.trim()) {
                        headers['x-cg-pro-api-key'] = apiKey.trim()
                    }

                    const url = `${baseUrl}/simple/price?ids=${encodeURIComponent(asset.coingeckoId)}&vs_currencies=usd`
                    const controller = new AbortController()
                    const timer = timeoutMs > 0
                        ? setTimeout(() => controller.abort(new Error(`Source request timed out after ${timeoutMs}ms`)), timeoutMs)
                        : undefined

                    let response: Response
                    try {
                        response = await fetchFn(url, {
                            headers,
                            method: 'GET',
                            signal: controller.signal
                        })
                    } finally {
                        if (timer) clearTimeout(timer)
                    }

                    if (!response.ok) {
                        const retryable = isRetryableHttpStatus(response.status)
                        const reason: AssetReconciliationReason = response.status === 404
                            ? 'SOURCE_NOT_LISTED'
                            : 'SOURCE_ERROR'
                        throw new SourceFetchError(
                            `CoinGecko ping failed: ${response.status} ${response.statusText}`,
                            reason,
                            retryable
                        )
                    }

                    const data = (await response.json()) as Record<string, any>
                    if (!data || !data[asset.coingeckoId]) {
                        throw new SourceFetchError(
                            `CoinGecko ID ${asset.coingeckoId} not found in response`,
                            'SOURCE_NOT_LISTED',
                            false
                        )
                    }
                }

                const refreshedAt = new Date(now()).toISOString()
                const commit = commitFreshnessSafely(sym, refreshedAt, false, asset, committedSymbols)
                if (commit.outcome === 'delisted') {
                    logger.warn(`[ASSET-REGISTRY] Asset ${sym} was delisted before refreshed source could be committed; skipping write.`)
                    return {
                        symbol: sym,
                        state: 'delisted',
                        reason: 'ASSET_DELISTED',
                        refreshed: false,
                        wrote: false,
                        attempts: totalAttempts,
                        retryable: false
                    }
                }
                if (commit.outcome === 'unknown') {
                    return {
                        symbol: sym,
                        state: 'unknown',
                        reason: 'WRITE_OUTCOME_UNKNOWN',
                        refreshed: false,
                        wrote: false,
                        attempts: totalAttempts,
                        retryable: false,
                        error: commit.error
                    }
                }

                logger.info(`[ASSET-REGISTRY] Successfully refreshed source for asset: ${sym}`, {
                    attempt: totalAttempts,
                    wrote: commit.wrote,
                    alreadyCommitted: commit.alreadyCommitted
                })
                return {
                    symbol: sym,
                    state: 'reconciled',
                    reason: commit.alreadyCommitted ? 'ALREADY_COMMITTED' : 'REFRESHED',
                    refreshed: true,
                    wrote: commit.wrote,
                    alreadyCommitted: commit.alreadyCommitted,
                    attempts: totalAttempts,
                    retryable: false,
                    asset: toAssetRecord(commit.asset, false, false, 'reconciled')
                }
            } catch (error) {
                lastFailure = classifySourceError(error)
                logger.error(`[ASSET-REGISTRY] Failed to refresh source for ${sym}: ${lastFailure.message}`, {
                    attempt,
                    maxAttempts,
                    reason: lastFailure.reason,
                    retryable: lastFailure.retryable
                })

                if (!lastFailure.retryable || attempt >= maxAttempts) {
                    break
                }

                await sleep(retryDelayMs * attempt)
            }
        }

        const lastRefreshed = lastAsset?.lastRefreshedAt
        if (lastAsset && this.isAssetQuarantineExpired(lastRefreshed)) {
            const targetTimestamp = lastRefreshed ?? new Date(0).toISOString()
            logger.warn(`[ASSET-REGISTRY] Quarantining asset ${sym} due to failed refresh and expired freshness policy.`)
            const quarantineCommit = commitFreshnessSafely(sym, targetTimestamp, true, lastAsset, committedSymbols)

            if (quarantineCommit.outcome === 'delisted') {
                return {
                    symbol: sym,
                    state: 'delisted',
                    reason: 'ASSET_DELISTED',
                    refreshed: false,
                    wrote: false,
                    attempts: totalAttempts,
                    retryable: false,
                    error: lastFailure.message
                }
            }
            if (quarantineCommit.outcome === 'unknown') {
                return {
                    symbol: sym,
                    state: 'unknown',
                    reason: 'WRITE_OUTCOME_UNKNOWN',
                    refreshed: false,
                    wrote: false,
                    attempts: totalAttempts,
                    retryable: false,
                    error: quarantineCommit.error
                }
            }

            return {
                symbol: sym,
                state: 'quarantined',
                reason: quarantineCommit.alreadyCommitted ? 'ALREADY_COMMITTED' : 'ASSET_QUARANTINED',
                refreshed: false,
                wrote: quarantineCommit.wrote,
                alreadyCommitted: quarantineCommit.alreadyCommitted,
                attempts: totalAttempts,
                retryable: false,
                asset: toAssetRecord(
                    quarantineCommit.asset,
                    this.isAssetStale(quarantineCommit.asset.lastRefreshedAt),
                    true,
                    'quarantined'
                ),
                error: lastFailure.message
            }
        }

        return {
            symbol: sym,
            state: 'failed',
            reason: lastFailure.reason,
            refreshed: false,
            wrote: false,
            attempts: totalAttempts,
            retryable: lastFailure.retryable,
            asset: lastAsset
                ? toAssetRecord(
                    lastAsset,
                    this.isAssetStale(lastAsset.lastRefreshedAt),
                    lastAsset.isQuarantined,
                    'failed'
                )
                : undefined,
            error: lastFailure.message
        }
    },

    async refreshAssetSource(symbol: string, options?: ReconcileAssetOptions): Promise<boolean> {
        const result = await this.reconcileAssetSource(symbol, options)
        return result.refreshed
    },

    async refreshAllAssetSources(options: ReconcileAssetOptions = {}): Promise<
        Record<
            string,
            {
                success: boolean
                error?: string
                state: AssetReconciliationState
                reason: AssetReconciliationReason
                attempts: number
                wrote: boolean
                alreadyCommitted?: boolean
            }
        >
    > {
        const assets = databaseService.listAssets(false)
        const committedSymbols = options.committedSymbols ?? new Set<string>()
        const results: Record<
            string,
            {
                success: boolean
                error?: string
                state: AssetReconciliationState
                reason: AssetReconciliationReason
                attempts: number
                wrote: boolean
                alreadyCommitted?: boolean
            }
        > = {}

        const seen = new Set<string>()
        for (const a of assets) {
            const sym = normalizeSymbol(a.symbol)
            if (seen.has(sym)) continue
            seen.add(sym)

            try {
                const outcome = await this.reconcileAssetSource(sym, {
                    ...options,
                    committedSymbols
                })
                results[sym] = {
                    success: outcome.refreshed,
                    error: outcome.error,
                    state: outcome.state,
                    reason: outcome.reason,
                    attempts: outcome.attempts,
                    wrote: outcome.wrote,
                    alreadyCommitted: outcome.alreadyCommitted
                }
            } catch (err) {
                results[sym] = {
                    success: false,
                    error: err instanceof Error ? err.message : String(err),
                    state: 'unknown',
                    reason: 'READ_ERROR',
                    attempts: 0,
                    wrote: false
                }
            }
        }

        return results
    },

    /**
     * Reconcile the set of asset symbols referenced by a portfolio while loading.
     *
     * Deduplicates symbols so repeated references or retries never duplicate
     * committed writes. Assets removed mid-load resolve to `delisted`; ambiguous
     * read/write failures resolve to explicit `unknown` (`safeToTrade: false`).
     */
    async reconcilePortfolioAssets(
        symbols: string[],
        options: ReconcilePortfolioAssetsOptions = {}
    ): Promise<PortfolioAssetReconciliationResult> {
        const maxAttempts = clampMaxAttempts(options.maxAttempts)
        const retryDelayMs = normalizeRetryDelayMs(options.retryDelayMs)
        const sleep = options.sleep ?? defaultSleep
        const now = options.now ?? Date.now
        const committedSymbols = options.committedSymbols ?? new Set<string>()
        const refreshStale = options.refreshStale ?? false

        const uniqueSymbols = Array.from(
            new Set(symbols.map(normalizeSymbol).filter(Boolean))
        )

        const assets: Record<string, AssetReconciliationResult> = {}
        const activeSymbols: string[] = []
        const delistedSymbols: string[] = []
        const disabledSymbols: string[] = []
        const quarantinedSymbols: string[] = []
        const unknownSymbols: string[] = []
        const failedSymbols: string[] = []

        const recordOutcome = (result: AssetReconciliationResult) => {
            assets[result.symbol] = result
            switch (result.state) {
                case 'reconciled':
                    activeSymbols.push(result.symbol)
                    break
                case 'delisted':
                    delistedSymbols.push(result.symbol)
                    break
                case 'disabled':
                    disabledSymbols.push(result.symbol)
                    break
                case 'quarantined':
                    quarantinedSymbols.push(result.symbol)
                    break
                case 'unknown':
                    unknownSymbols.push(result.symbol)
                    break
                case 'failed':
                    failedSymbols.push(result.symbol)
                    break
            }
        }

        for (const sym of uniqueSymbols) {
            const readResult = await readAssetWithBoundedRetry(sym, maxAttempts, retryDelayMs, sleep)
            if (readResult.outcome === 'unknown') {
                recordOutcome({
                    symbol: sym,
                    state: 'unknown',
                    reason: 'READ_ERROR',
                    refreshed: false,
                    wrote: false,
                    attempts: readResult.attempts,
                    retryable: false,
                    error: readResult.error
                })
                continue
            }
            if (readResult.outcome === 'delisted') {
                recordOutcome({
                    symbol: sym,
                    state: 'delisted',
                    reason: 'ASSET_DELISTED',
                    refreshed: false,
                    wrote: false,
                    attempts: readResult.attempts,
                    retryable: false
                })
                continue
            }

            const raw = readResult.asset
            const stale = this.isAssetStale(raw.lastRefreshedAt)

            if (!raw.enabled) {
                recordOutcome({
                    symbol: sym,
                    state: 'disabled',
                    reason: 'ASSET_DISABLED',
                    refreshed: false,
                    wrote: false,
                    attempts: readResult.attempts,
                    retryable: false,
                    asset: toAssetRecord(raw, stale, raw.isQuarantined, 'disabled')
                })
                continue
            }

            if (refreshStale && (stale || raw.isQuarantined)) {
                const refreshed = await this.reconcileAssetSource(sym, {
                    ...options,
                    committedSymbols
                })
                recordOutcome(refreshed)
                continue
            }

            if (raw.isQuarantined) {
                recordOutcome({
                    symbol: sym,
                    state: 'quarantined',
                    reason: 'ASSET_QUARANTINED',
                    refreshed: false,
                    wrote: false,
                    attempts: readResult.attempts,
                    retryable: false,
                    asset: toAssetRecord(raw, stale, true, 'quarantined')
                })
                continue
            }

            if (this.isAssetQuarantineExpired(raw.lastRefreshedAt)) {
                const commit = commitFreshnessSafely(
                    sym,
                    raw.lastRefreshedAt ?? new Date(0).toISOString(),
                    true,
                    raw,
                    committedSymbols
                )
                if (commit.outcome === 'delisted') {
                    recordOutcome({
                        symbol: sym,
                        state: 'delisted',
                        reason: 'ASSET_DELISTED',
                        refreshed: false,
                        wrote: false,
                        attempts: readResult.attempts,
                        retryable: false
                    })
                    continue
                }
                if (commit.outcome === 'unknown') {
                    recordOutcome({
                        symbol: sym,
                        state: 'unknown',
                        reason: 'WRITE_OUTCOME_UNKNOWN',
                        refreshed: false,
                        wrote: false,
                        attempts: readResult.attempts,
                        retryable: false,
                        error: commit.error
                    })
                    continue
                }
                recordOutcome({
                    symbol: sym,
                    state: 'quarantined',
                    reason: commit.alreadyCommitted ? 'ALREADY_COMMITTED' : 'ASSET_QUARANTINED',
                    refreshed: false,
                    wrote: commit.wrote,
                    alreadyCommitted: commit.alreadyCommitted,
                    attempts: readResult.attempts,
                    retryable: false,
                    asset: toAssetRecord(commit.asset, stale, true, 'quarantined')
                })
                continue
            }

            recordOutcome({
                symbol: sym,
                state: 'reconciled',
                reason: 'FRESH',
                refreshed: false,
                wrote: false,
                attempts: readResult.attempts,
                retryable: false,
                asset: toAssetRecord(raw, stale, false, 'reconciled')
            })
        }

        let status: PortfolioAssetReconciliationResult['status'] = 'reconciled'
        if (unknownSymbols.length > 0) {
            status = 'unknown'
        } else if (
            delistedSymbols.length > 0
            || disabledSymbols.length > 0
            || quarantinedSymbols.length > 0
            || failedSymbols.length > 0
        ) {
            status = 'degraded'
        }

        return {
            status,
            safeToTrade: status === 'reconciled',
            assets,
            activeSymbols,
            delistedSymbols,
            disabledSymbols,
            quarantinedSymbols,
            unknownSymbols,
            failedSymbols,
            reconciledAt: new Date(now()).toISOString()
        }
    }
}
