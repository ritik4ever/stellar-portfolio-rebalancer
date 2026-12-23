import { createHash } from 'node:crypto'
import { databaseService } from './databaseService.js'
import { issuerMetadataService } from './issuerMetadataService.js'
import {
    AssetRegistryConflictError,
    AssetRegistryValidationError,
    parseAssetCreatePayload
} from './assetRegistryValidation.js'
import { logger } from '../utils/logger.js'
import { getCorrelationId } from '../utils/requestContext.js'
import { redactString } from '../utils/secretRedactor.js'
import { getFeatureFlags } from '../config/featureFlags.js'

export type AssetReconciliationOutcome = 'success' | 'rejected' | 'delisted'

export interface AssetReconciliationRecord {
    event: 'asset_registry_reconciliation'
    domain: 'asset_registry'
    source: string
    outcome: AssetReconciliationOutcome
    reasonCode: string
    canonicalCode: string
    issuerIdentity: string
    issuerType: 'classic' | 'contract' | 'native' | 'unknown'
    correlationRef: string
    statusFlags?: Record<string, string | number | boolean>
}

function asIssuer(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Deterministic, non-reversible reference for correlating logs without exposing raw IDs. */
export function redactCorrelationId(correlationId?: unknown): string {
    const raw = (typeof correlationId === 'string' && correlationId.trim()) || getCorrelationId() || ''
    if (!raw) return 'none'
    return `corr-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`
}

/** Classify a Stellar issuer/contract identity and mask anything that looks like a secret. */
export function resolveIssuerIdentity(issuer?: unknown): {
    issuerIdentity: string
    issuerType: 'classic' | 'contract' | 'native' | 'unknown'
} {
    const raw = asIssuer(issuer)
    if (!raw) return { issuerIdentity: 'none', issuerType: 'unknown' }
    if (raw.toUpperCase() === 'XLM' || raw.toLowerCase() === 'native') {
        return { issuerIdentity: 'native', issuerType: 'native' }
    }
    const safe = redactString(raw)
    if (/^G[A-Z2-7]{55}$/.test(raw)) return { issuerIdentity: safe, issuerType: 'classic' }
    if (/^C[A-Z2-7]{55}$/.test(raw)) return { issuerIdentity: safe, issuerType: 'contract' }
    return { issuerIdentity: safe, issuerType: 'unknown' }
}

/** Emit a credential-safe reconciliation outcome record for operators. */
export function recordAssetReconciliationOutcome(input: {
    source: string
    outcome: AssetReconciliationOutcome
    reasonCode: string
    canonicalCode?: unknown
    issuer?: unknown
    correlationId?: unknown
    statusFlags?: Record<string, string | number | boolean>
}): AssetReconciliationRecord {
    const canonicalCode = redactString(
        typeof input.canonicalCode === 'string' ? input.canonicalCode.trim().toUpperCase() : 'UNKNOWN'
    ) || 'UNKNOWN'
    const { issuerIdentity, issuerType } = resolveIssuerIdentity(input.issuer)
    const record: AssetReconciliationRecord = {
        event: 'asset_registry_reconciliation',
        domain: 'asset_registry',
        source: input.source,
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        canonicalCode,
        issuerIdentity,
        issuerType,
        correlationRef: redactCorrelationId(input.correlationId),
    }
    if (input.statusFlags && Object.keys(input.statusFlags).length > 0) {
        const safeFlags: Record<string, string | number | boolean> = {}
        for (const [key, value] of Object.entries(input.statusFlags)) {
            safeFlags[redactString(key)] = typeof value === 'string' ? redactString(value) : value
        }
        record.statusFlags = safeFlags
    }
    const message = `[ASSET-REGISTRY] reconciliation ${input.outcome}`
    if (input.outcome === 'success') logger.info(record, message)
    else logger.warn(record, message)
    return record
}

const STALE_POLICY_MS = 24 * 60 * 60 * 1000 // 24 hours
const QUARANTINE_POLICY_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

export type AssetVerificationStatus = 'pending' | 'verified' | 'rejected'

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

        if (!isQuarantined && this.isAssetQuarantineExpired(asset.lastRefreshedAt)) {
            logger.warn(`[QUARANTINE] Asset ${asset.symbol} has not been refreshed since ${asset.lastRefreshedAt ?? 'never'}. Automatically quarantining.`);
            databaseService.setAssetFreshness(asset.symbol, asset.lastRefreshedAt ?? new Date(0).toISOString(), true);
            isQuarantined = true;
        }

        return {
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
    },

    list(enabledOnly: boolean = true): AssetRecord[] {
        const rawAssets = databaseService.listAssets(false)
        const mapped = rawAssets.map(a => this.checkAndApplyAutoQuarantine(a))
        
        if (enabledOnly) {
            return mapped.filter(a => a.enabled && !a.isQuarantined)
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

    /** Read-only snapshot of enabled symbols; does not trigger auto-quarantine writes. */
    getListedSymbolsSnapshot(): string[] {
        return databaseService.listAssets(false)
            .filter((a: any) => a.enabled && !a.isQuarantined)
            .map((a: any) => a.symbol)
    },

    /**
     * Reconcile one asset while a portfolio is loading and trace the outcome.
     * `previouslyListed` distinguishes a mid-load delist from an unknown code.
     * Does not change any returned validation errors or persisted state.
     */
    reconcileForPortfolioLoad(
        symbol: string,
        options: { previouslyListed?: boolean; correlationId?: unknown } = {}
    ): { status: AssetReconciliationOutcome; reasonCode: string; asset?: AssetRecord } {
        const canonicalCode = typeof symbol === 'string' ? symbol.trim().toUpperCase() : ''
        const asset = canonicalCode ? this.getBySymbol(canonicalCode) : undefined
        const issuer = asset?.issuerAccount ?? asset?.contractAddress
        const statusFlags: Record<string, string | number | boolean> = {
            enabled: asset?.enabled ?? false,
            isQuarantined: asset?.isQuarantined ?? false,
            stale: asset?.stale ?? true,
        }
        if (asset?.verificationStatus) statusFlags.verificationStatus = asset.verificationStatus

        if (asset && asset.enabled && !asset.isQuarantined) {
            const reasonCode = 'PORTFOLIO_LOAD_RECONCILED'
            recordAssetReconciliationOutcome({
                source: 'portfolio_load',
                outcome: 'success',
                reasonCode,
                canonicalCode,
                issuer,
                correlationId: options.correlationId,
                statusFlags,
            })
            return { status: 'success', reasonCode, asset }
        }

        const delisted = options.previouslyListed === true
        const outcome: AssetReconciliationOutcome = delisted ? 'delisted' : 'rejected'
        const reasonCode = delisted
            ? 'ASSET_DELISTED_DURING_LOAD'
            : asset
                ? 'ASSET_UNAVAILABLE_FOR_PORTFOLIO_LOAD'
                : 'ASSET_UNKNOWN'
        recordAssetReconciliationOutcome({
            source: 'portfolio_load',
            outcome,
            reasonCode,
            canonicalCode,
            issuer,
            correlationId: options.correlationId,
            statusFlags,
        })
        return { status: outcome, reasonCode, asset }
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
        try {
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
            recordAssetReconciliationOutcome({
                source: 'asset_registry.add',
                outcome: 'success',
                reasonCode: 'ASSET_ADDED',
                canonicalCode: parsed.symbol,
                issuer: parsed.issuerAccount ?? parsed.contractAddress,
                statusFlags: { issuerMetadataFetched: Boolean(metadata) },
            })
        } catch (err) {
            recordAssetReconciliationOutcome({
                source: 'asset_registry.add',
                outcome: 'rejected',
                reasonCode: err instanceof AssetRegistryConflictError
                    ? 'ASSET_CONFLICT'
                    : err instanceof AssetRegistryValidationError
                        ? 'VALIDATION_FAILED'
                        : 'REGISTRY_OPERATION_FAILED',
                canonicalCode: symbol,
                issuer: asIssuer(options.issuerAccount) ?? asIssuer(options.contractAddress),
                statusFlags: { error: err instanceof Error ? err.name : 'UnknownError' },
            })
            throw err
        }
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
        let submittedSymbol: string
        try {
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
            recordAssetReconciliationOutcome({
                source: 'asset_registry.submitForVerification',
                outcome: 'success',
                reasonCode: 'SUBMITTED_FOR_VERIFICATION',
                canonicalCode: parsed.symbol,
                issuer: parsed.issuerAccount ?? parsed.contractAddress,
                statusFlags: { verificationStatus: 'pending' },
            })
            submittedSymbol = parsed.symbol
        } catch (err) {
            recordAssetReconciliationOutcome({
                source: 'asset_registry.submitForVerification',
                outcome: 'rejected',
                reasonCode: err instanceof AssetRegistryConflictError
                    ? 'ASSET_CONFLICT'
                    : err instanceof AssetRegistryValidationError
                        ? 'VALIDATION_FAILED'
                        : 'REGISTRY_OPERATION_FAILED',
                canonicalCode: symbol,
                issuer: asIssuer(options.issuerAccount) ?? asIssuer(options.contractAddress),
                statusFlags: { error: err instanceof Error ? err.name : 'UnknownError' },
            })
            throw err
        }
        return this.getBySymbol(submittedSymbol)!
    },

    /** Assets awaiting an admin decision, oldest submission first. */
    listPendingVerifications(): AssetRecord[] {
        return databaseService
            .listAssetsByVerificationStatus('pending')
            .map(a => this.checkAndApplyAutoQuarantine(a))
    },

    
    approveVerification(symbol: string, reviewedBy: string, notes?: string): AssetRecord {
        let decidedSymbol: string
        try {
            const asset = this.requirePending(symbol, 'approved')
            databaseService.setAssetVerification(asset.symbol, 'verified', { reviewedBy, notes })
            logger.info('[ASSET-REGISTRY] Asset issuer verified', { symbol: asset.symbol, reviewedBy })
            recordAssetReconciliationOutcome({
                source: 'asset_registry.approveVerification',
                outcome: 'success',
                reasonCode: 'ISSUER_VERIFIED',
                canonicalCode: asset.symbol,
                issuer: asset.issuerAccount ?? asset.contractAddress,
                statusFlags: { verificationStatus: 'verified' },
            })
            decidedSymbol = asset.symbol
        } catch (err) {
            recordAssetReconciliationOutcome({
                source: 'asset_registry.approveVerification',
                outcome: 'rejected',
                reasonCode: err instanceof AssetVerificationError
                    ? (err.message.includes('not found') ? 'ASSET_NOT_FOUND' : 'VERIFICATION_NOT_PENDING')
                    : 'VERIFICATION_PERSISTENCE_FAILED',
                canonicalCode: symbol,
                statusFlags: { error: err instanceof Error ? err.name : 'UnknownError' },
            })
            throw err
        }
        return this.getBySymbol(decidedSymbol)!
    },

   
    rejectVerification(symbol: string, reviewedBy: string, notes?: string): AssetRecord {
        let decidedSymbol: string
        try {
            const asset = this.requirePending(symbol, 'rejected')
            databaseService.setAssetVerification(asset.symbol, 'rejected', { reviewedBy, notes })
            logger.warn('[ASSET-REGISTRY] Asset issuer rejected', { symbol: asset.symbol, reviewedBy, notes })
            recordAssetReconciliationOutcome({
                source: 'asset_registry.rejectVerification',
                outcome: 'rejected',
                reasonCode: 'ISSUER_REJECTED',
                canonicalCode: asset.symbol,
                issuer: asset.issuerAccount ?? asset.contractAddress,
                statusFlags: { verificationStatus: 'rejected' },
            })
            decidedSymbol = asset.symbol
        } catch (err) {
            recordAssetReconciliationOutcome({
                source: 'asset_registry.rejectVerification',
                outcome: 'rejected',
                reasonCode: err instanceof AssetVerificationError
                    ? (err.message.includes('not found') ? 'ASSET_NOT_FOUND' : 'VERIFICATION_NOT_PENDING')
                    : 'VERIFICATION_PERSISTENCE_FAILED',
                canonicalCode: symbol,
                statusFlags: { error: err instanceof Error ? err.name : 'UnknownError' },
            })
            throw err
        }
        return this.getBySymbol(decidedSymbol)!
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
        const before = databaseService.getAssetBySymbol(symbol)
        const removed = databaseService.removeAsset(symbol)
        recordAssetReconciliationOutcome({
            source: 'asset_registry.remove',
            outcome: removed ? 'delisted' : 'rejected',
            reasonCode: removed ? 'ASSET_REMOVED' : 'ASSET_NOT_FOUND',
            canonicalCode: symbol,
            issuer: before?.issuerAccount ?? before?.contractAddress,
        })
        return removed
    },

    setEnabled(symbol: string, enabled: boolean): boolean {
        const before = databaseService.getAssetBySymbol(symbol)
        const ok = databaseService.setAssetEnabled(symbol, enabled)
        recordAssetReconciliationOutcome({
            source: 'asset_registry.setEnabled',
            outcome: !ok ? 'rejected' : enabled ? 'success' : 'delisted',
            reasonCode: !ok ? 'ASSET_NOT_FOUND' : enabled ? 'ASSET_ENABLED' : 'ASSET_DISABLED',
            canonicalCode: symbol,
            issuer: before?.issuerAccount ?? before?.contractAddress,
            statusFlags: { enabled },
        })
        return ok
    },

    setQuarantined(symbol: string, quarantined: boolean): boolean {
        return databaseService.setAssetQuarantined(symbol, quarantined)
    },

    async refreshAssetSource(symbol: string): Promise<boolean> {
        const asset = databaseService.getAssetBySymbol(symbol)
        if (!asset) {
            logger.error(`[ASSET-REGISTRY] Cannot refresh non-existent asset: ${symbol}`)
            recordAssetReconciliationOutcome({
                source: 'asset_registry.refreshAssetSource',
                outcome: 'rejected',
                reasonCode: 'ASSET_NOT_FOUND',
                canonicalCode: symbol,
            })
            return false
        }

        try {
            logger.info(`[ASSET-REGISTRY] Refreshing source for asset: ${symbol}`)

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

                const url = `${baseUrl}/simple/price?ids=${asset.coingeckoId}&vs_currencies=usd`
                const response = await fetch(url, { headers, method: 'GET' })

                if (!response.ok) {
                    throw new Error(`CoinGecko ping failed: ${response.status} ${response.statusText}`)
                }

                const data = (await response.json()) as Record<string, any>
                if (!data || !data[asset.coingeckoId]) {
                    throw new Error(`CoinGecko ID ${asset.coingeckoId} not found in response`)
                }
            }

            databaseService.setAssetFreshness(symbol, new Date().toISOString(), false)
            logger.info(`[ASSET-REGISTRY] Successfully refreshed source for asset: ${symbol}`)
            recordAssetReconciliationOutcome({
                source: 'asset_registry.refreshAssetSource',
                outcome: 'success',
                reasonCode: 'SOURCE_REFRESH_OK',
                canonicalCode: symbol,
                issuer: asset.issuerAccount ?? asset.contractAddress,
            })
            return true
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error)
            logger.error(`[ASSET-REGISTRY] Failed to refresh source for ${symbol}: ${errorMsg}`)

            const lastRefreshed = asset.lastRefreshedAt
            const isQuarantineExpired = this.isAssetQuarantineExpired(lastRefreshed)

            if (isQuarantineExpired) {
                logger.warn(`[ASSET-REGISTRY] Quarantining asset ${symbol} due to failed refresh and expired freshness policy.`)
                databaseService.setAssetFreshness(symbol, lastRefreshed ?? new Date(0).toISOString(), true)
            }

            recordAssetReconciliationOutcome({
                source: 'asset_registry.refreshAssetSource',
                outcome: 'rejected',
                reasonCode: 'SOURCE_REFRESH_FAILED',
                canonicalCode: symbol,
                issuer: asset.issuerAccount ?? asset.contractAddress,
                statusFlags: { quarantined: isQuarantineExpired },
            })
            return false
        }
    },

    async refreshAllAssetSources(): Promise<Record<string, { success: boolean; error?: string }>> {
        const assets = databaseService.listAssets(false)
        const results: Record<string, { success: boolean; error?: string }> = {}

        for (const a of assets) {
            try {
                const ok = await this.refreshAssetSource(a.symbol)
                results[a.symbol] = { success: ok }
            } catch (err) {
                results[a.symbol] = { 
                    success: false, 
                    error: err instanceof Error ? err.message : String(err) 
                }
            }
        }

        return results
    }
}
