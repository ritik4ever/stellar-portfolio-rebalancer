import { createHash } from 'node:crypto'
import { databaseService } from './databaseService.js'
import { issuerMetadataService } from './issuerMetadataService.js'
import {
    AssetRegistryConflictError,
    AssetRegistryValidationError,
    parseAssetCreatePayload
} from './assetRegistryValidation.js'
import { logger } from '../utils/logger.js'
import { getCorrelationId, getRequestId } from '../utils/requestContext.js'
import { redactString } from '../utils/secretRedactor.js'
import { getFeatureFlags } from '../config/featureFlags.js'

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

export type AssetReconciliationOutcome = 'success' | 'rejected' | 'delisted'

export type AssetReconciliationReasonCode =
    | 'RECONCILED'
    | 'ASSET_ADDED'
    | 'ASSET_REFRESHED'
    | 'VERIFICATION_SUBMITTED'
    | 'VERIFICATION_APPROVED'
    | 'VERIFICATION_REJECTED'
    | 'ASSET_UNKNOWN'
    | 'ASSET_DISABLED'
    | 'ASSET_QUARANTINED'
    | 'ASSET_VALIDATION_FAILED'
    | 'ASSET_CONFLICT'
    | 'ASSET_REFRESH_FAILED'
    | 'ASSET_DELISTED_DURING_LOAD'

export type AssetIssuerType = 'classic' | 'contract' | 'native' | 'unknown'

export interface AssetReconciliationTrace {
    domain: 'asset_registry'
    source: string
    outcome: AssetReconciliationOutcome
    reasonCode: AssetReconciliationReasonCode
    canonicalCode: string
    issuerIdentity: string
    issuerType: AssetIssuerType
    correlationRef: string
    verificationStatus?: AssetVerificationStatus
    enabled?: boolean
    isQuarantined?: boolean
    evaluatedAt: string
}

export interface AssetReconciliationOptions {
    source?: string
    correlationId?: string
    /** True when the asset was present/enabled when the portfolio load started. */
    previouslyListed?: boolean
    /** Optional fallback issuer identity if the registry record is no longer present. */
    issuerAccount?: string
    contractAddress?: string
}

export interface AssetReconciliationResult {
    outcome: AssetReconciliationOutcome
    reasonCode: AssetReconciliationReasonCode
    asset?: AssetRecord
    trace: AssetReconciliationTrace
}

/**
 * Produce a stable, redacted correlation reference so operators can tie
 * reconciliation logs together without exposing raw request/session IDs.
 */
export function redactCorrelationId(correlationId?: string): string {
    const raw = (correlationId ?? getCorrelationId() ?? getRequestId())?.trim()
    if (!raw) return 'none'
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8)
    return `corr-${digest}`
}

/**
 * Normalize issuer identity for diagnostics while redacting any accidental
 * credential-like value (for example, a Stellar secret key passed in place of
 * a public issuer account).
 */
export function resolveIssuerIdentity(
    canonicalCode: string,
    issuerAccount?: string,
    contractAddress?: string
): { issuerIdentity: string; issuerType: AssetIssuerType } {
    const trimmedIssuer = issuerAccount?.trim()
    if (trimmedIssuer) {
        return {
            issuerIdentity: redactString(trimmedIssuer),
            issuerType: 'classic',
        }
    }

    const trimmedContract = contractAddress?.trim()
    if (trimmedContract) {
        return {
            issuerIdentity: redactString(trimmedContract),
            issuerType: 'contract',
        }
    }

    if (canonicalCode === 'XLM') {
        return { issuerIdentity: 'native', issuerType: 'native' }
    }

    return { issuerIdentity: 'unknown', issuerType: 'unknown' }
}

/**
 * Emit a single structured reconciliation outcome log for asset registry
 * operations. `success` logs at info; `rejected` and `delisted` log at warn.
 */
export function recordAssetReconciliationOutcome(input: {
    source: string
    outcome: AssetReconciliationOutcome
    reasonCode: AssetReconciliationReasonCode
    symbol: string
    issuerAccount?: string
    contractAddress?: string
    verificationStatus?: AssetVerificationStatus
    enabled?: boolean
    isQuarantined?: boolean
    correlationId?: string
}): AssetReconciliationTrace {
    const canonicalCode = redactString(input.symbol.trim().toUpperCase())
    const { issuerIdentity, issuerType } = resolveIssuerIdentity(
        canonicalCode,
        input.issuerAccount,
        input.contractAddress
    )

    const trace: AssetReconciliationTrace = {
        domain: 'asset_registry',
        source: input.source,
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        canonicalCode,
        issuerIdentity,
        issuerType,
        correlationRef: redactCorrelationId(input.correlationId),
        ...(input.verificationStatus !== undefined ? { verificationStatus: input.verificationStatus } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.isQuarantined !== undefined ? { isQuarantined: input.isQuarantined } : {}),
        evaluatedAt: new Date().toISOString(),
    }

    const message = `[ASSET-REGISTRY] reconciliation ${trace.outcome}`
    try {
        if (trace.outcome === 'success') logger.info(message, trace)
        else logger.warn(message, trace)
    } catch {
        // Observability logging must never change asset registry behavior.
    }

    return trace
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

    reconcileForPortfolioLoad(
        symbol: string,
        options: AssetReconciliationOptions = {}
    ): AssetReconciliationResult {
        const source = options.source ?? 'portfolio_load'
        const canonicalSymbol = symbol.trim().toUpperCase()
        const asset = this.getBySymbol(canonicalSymbol)

        if (!asset) {
            const outcome: AssetReconciliationOutcome = options.previouslyListed ? 'delisted' : 'rejected'
            const reasonCode: AssetReconciliationReasonCode = options.previouslyListed
                ? 'ASSET_DELISTED_DURING_LOAD'
                : 'ASSET_UNKNOWN'
            const trace = recordAssetReconciliationOutcome({
                source,
                outcome,
                reasonCode,
                symbol: canonicalSymbol,
                issuerAccount: options.issuerAccount,
                contractAddress: options.contractAddress,
                correlationId: options.correlationId,
            })
            return { outcome, reasonCode, asset: undefined, trace }
        }

        if (!asset.enabled) {
            const outcome: AssetReconciliationOutcome = options.previouslyListed ? 'delisted' : 'rejected'
            const reasonCode: AssetReconciliationReasonCode = options.previouslyListed
                ? 'ASSET_DELISTED_DURING_LOAD'
                : 'ASSET_DISABLED'
            const trace = recordAssetReconciliationOutcome({
                source,
                outcome,
                reasonCode,
                symbol: asset.symbol,
                issuerAccount: asset.issuerAccount ?? options.issuerAccount,
                contractAddress: asset.contractAddress ?? options.contractAddress,
                verificationStatus: asset.verificationStatus,
                enabled: asset.enabled,
                isQuarantined: asset.isQuarantined,
                correlationId: options.correlationId,
            })
            return { outcome, reasonCode, asset, trace }
        }

        if (asset.isQuarantined) {
            const trace = recordAssetReconciliationOutcome({
                source,
                outcome: 'rejected',
                reasonCode: 'ASSET_QUARANTINED',
                symbol: asset.symbol,
                issuerAccount: asset.issuerAccount ?? options.issuerAccount,
                contractAddress: asset.contractAddress ?? options.contractAddress,
                verificationStatus: asset.verificationStatus,
                enabled: asset.enabled,
                isQuarantined: asset.isQuarantined,
                correlationId: options.correlationId,
            })
            return { outcome: 'rejected', reasonCode: 'ASSET_QUARANTINED', asset, trace }
        }

        const trace = recordAssetReconciliationOutcome({
            source,
            outcome: 'success',
            reasonCode: 'RECONCILED',
            symbol: asset.symbol,
            issuerAccount: asset.issuerAccount ?? options.issuerAccount,
            contractAddress: asset.contractAddress ?? options.contractAddress,
            verificationStatus: asset.verificationStatus,
            enabled: asset.enabled,
            isQuarantined: asset.isQuarantined,
            correlationId: options.correlationId,
        })
        return { outcome: 'success', reasonCode: 'RECONCILED', asset, trace }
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
        let parsed
        try {
            parsed = parseAssetCreatePayload(symbol, name, options)
        } catch (error) {
            if (error instanceof AssetRegistryValidationError) {
                recordAssetReconciliationOutcome({
                    source: 'registry_add',
                    outcome: 'rejected',
                    reasonCode: 'ASSET_VALIDATION_FAILED',
                    symbol: typeof symbol === 'string' ? symbol : '',
                    issuerAccount: typeof options.issuerAccount === 'string' ? options.issuerAccount : undefined,
                    contractAddress: typeof options.contractAddress === 'string' ? options.contractAddress : undefined,
                })
            }
            throw error
        }
        const existing = databaseService.getAssetBySymbol(parsed.symbol)
        if (existing) {
            recordAssetReconciliationOutcome({
                source: 'registry_add',
                outcome: 'rejected',
                reasonCode: 'ASSET_CONFLICT',
                symbol: parsed.symbol,
                issuerAccount: parsed.issuerAccount ?? existing.issuerAccount,
                contractAddress: parsed.contractAddress ?? existing.contractAddress,
                enabled: existing.enabled,
                isQuarantined: existing.isQuarantined,
            })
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
            source: 'registry_add',
            outcome: 'success',
            reasonCode: 'ASSET_ADDED',
            symbol: parsed.symbol,
            issuerAccount: parsed.issuerAccount,
            contractAddress: parsed.contractAddress,
            verificationStatus: 'verified',
            enabled: true,
            isQuarantined: false,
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
        let parsed
        try {
            parsed = parseAssetCreatePayload(symbol, name, options)
        } catch (error) {
            if (error instanceof AssetRegistryValidationError) {
                recordAssetReconciliationOutcome({
                    source: 'verification_submit',
                    outcome: 'rejected',
                    reasonCode: 'ASSET_VALIDATION_FAILED',
                    symbol: typeof symbol === 'string' ? symbol : '',
                    issuerAccount: typeof options.issuerAccount === 'string' ? options.issuerAccount : undefined,
                    contractAddress: typeof options.contractAddress === 'string' ? options.contractAddress : undefined,
                })
            }
            throw error
        }
        const existing = databaseService.getAssetBySymbol(parsed.symbol)
        if (existing) {
            recordAssetReconciliationOutcome({
                source: 'verification_submit',
                outcome: 'rejected',
                reasonCode: 'ASSET_CONFLICT',
                symbol: parsed.symbol,
                issuerAccount: parsed.issuerAccount ?? existing.issuerAccount,
                contractAddress: parsed.contractAddress ?? existing.contractAddress,
                verificationStatus: existing.verificationStatus,
                enabled: existing.enabled,
                isQuarantined: existing.isQuarantined,
            })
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

        const created = this.getBySymbol(parsed.symbol)!
        recordAssetReconciliationOutcome({
            source: 'verification_submit',
            outcome: 'success',
            reasonCode: 'VERIFICATION_SUBMITTED',
            symbol: created.symbol,
            issuerAccount: created.issuerAccount,
            contractAddress: created.contractAddress,
            verificationStatus: created.verificationStatus,
            enabled: created.enabled,
            isQuarantined: created.isQuarantined,
        })
        return created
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
        const updated = this.getBySymbol(asset.symbol)!
        recordAssetReconciliationOutcome({
            source: 'verification_decision',
            outcome: 'success',
            reasonCode: 'VERIFICATION_APPROVED',
            symbol: updated.symbol,
            issuerAccount: updated.issuerAccount,
            contractAddress: updated.contractAddress,
            verificationStatus: updated.verificationStatus,
            enabled: updated.enabled,
            isQuarantined: updated.isQuarantined,
        })
        return updated
    },

   
    rejectVerification(symbol: string, reviewedBy: string, notes?: string): AssetRecord {
        const asset = this.requirePending(symbol, 'rejected')
        databaseService.setAssetVerification(asset.symbol, 'rejected', { reviewedBy, notes })
        logger.warn('[ASSET-REGISTRY] Asset issuer rejected', { symbol: asset.symbol, reviewedBy, notes })
        const updated = this.getBySymbol(asset.symbol)!
        recordAssetReconciliationOutcome({
            source: 'verification_decision',
            outcome: 'rejected',
            reasonCode: 'VERIFICATION_REJECTED',
            symbol: updated.symbol,
            issuerAccount: updated.issuerAccount,
            contractAddress: updated.contractAddress,
            verificationStatus: updated.verificationStatus,
            enabled: updated.enabled,
            isQuarantined: updated.isQuarantined,
        })
        return updated
    },

    requirePending(symbol: string, decision: string): AssetRecord {
        const asset = this.getBySymbol(symbol)
        if (!asset) {
            recordAssetReconciliationOutcome({
                source: 'verification_decision',
                outcome: 'rejected',
                reasonCode: 'ASSET_UNKNOWN',
                symbol,
            })
            throw new AssetVerificationError(`Asset ${symbol.toUpperCase()} not found`)
        }
        if (asset.verificationStatus !== 'pending') {
            recordAssetReconciliationOutcome({
                source: 'verification_decision',
                outcome: 'rejected',
                reasonCode: 'ASSET_CONFLICT',
                symbol: asset.symbol,
                issuerAccount: asset.issuerAccount,
                contractAddress: asset.contractAddress,
                verificationStatus: asset.verificationStatus,
                enabled: asset.enabled,
                isQuarantined: asset.isQuarantined,
            })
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

    async refreshAssetSource(symbol: string): Promise<boolean> {
        const asset = databaseService.getAssetBySymbol(symbol)
        if (!asset) {
            logger.error(`[ASSET-REGISTRY] Cannot refresh non-existent asset: ${symbol}`)
            recordAssetReconciliationOutcome({
                source: 'source_refresh',
                outcome: 'rejected',
                reasonCode: 'ASSET_UNKNOWN',
                symbol,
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
                source: 'source_refresh',
                outcome: 'success',
                reasonCode: 'ASSET_REFRESHED',
                symbol: asset.symbol,
                issuerAccount: asset.issuerAccount,
                contractAddress: asset.contractAddress,
                verificationStatus: asset.verificationStatus,
                enabled: asset.enabled,
                isQuarantined: false,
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
                source: 'source_refresh',
                outcome: 'rejected',
                reasonCode: 'ASSET_REFRESH_FAILED',
                symbol: asset.symbol,
                issuerAccount: asset.issuerAccount,
                contractAddress: asset.contractAddress,
                verificationStatus: asset.verificationStatus,
                enabled: asset.enabled,
                isQuarantined: isQuarantineExpired || asset.isQuarantined,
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
