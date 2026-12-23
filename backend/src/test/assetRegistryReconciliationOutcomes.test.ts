import { inspect } from 'node:util'
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// Valid Stellar public key (testnet/mock only — never live funds)
const TEST_ISSUER = 'GALS2LSWO2CEUPXWM6KV47SHRPY4GCHW4BXZWJTIPV2SBW2MVSGCVLPA'
// Synthetic secret key format for redaction assertions only
const FAKE_SECRET = 'S' + 'A'.repeat(55)

interface StoredAsset {
    symbol: string
    name: string
    contractAddress?: string
    issuerAccount?: string
    coingeckoId?: string
    enabled: boolean
    lastRefreshedAt?: string
    isQuarantined: boolean
    verificationStatus: 'pending' | 'verified' | 'rejected'
    verificationNotes?: string
    submittedBy?: string
    reviewedBy?: string
    reviewedAt?: string
}

const assets = new Map<string, StoredAsset>()

const loggerMock = vi.hoisted(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
}))

vi.mock('../utils/logger.js', () => ({
    logger: loggerMock,
    logAudit: vi.fn(),
}))

vi.mock('../config/featureFlags.js', () => ({
    getFeatureFlags: () => ({ enableIssuerMetadata: false, demoMode: false }),
}))

vi.mock('../services/issuerMetadataService.js', () => ({
    issuerMetadataService: { getMetadata: vi.fn(async () => undefined) },
}))

vi.mock('../services/databaseService.js', () => ({
    databaseService: {
        getAssetBySymbol: vi.fn((symbol: string) => assets.get(symbol.toUpperCase())),
        listAssets: vi.fn((enabledOnly = true) =>
            [...assets.values()].filter(a => (enabledOnly ? a.enabled && !a.isQuarantined : true)),
        ),
        listAssetsByVerificationStatus: vi.fn((status: string) =>
            [...assets.values()].filter(a => a.verificationStatus === status),
        ),
        addAsset: vi.fn((symbol: string, name: string, options: Record<string, any> = {}) => {
            const status = options.verificationStatus ?? 'verified'
            assets.set(symbol.toUpperCase(), {
                symbol: symbol.toUpperCase(),
                name,
                contractAddress: options.contractAddress,
                issuerAccount: options.issuerAccount,
                coingeckoId: options.coingeckoId,
                enabled: status === 'verified',
                lastRefreshedAt: new Date().toISOString(),
                isQuarantined: false,
                verificationStatus: status,
                submittedBy: options.submittedBy,
            })
        }),
        setAssetVerification: vi.fn((symbol: string, status: StoredAsset['verificationStatus'], options: Record<string, any> = {}) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.verificationStatus = status
            asset.verificationNotes = options.notes
            asset.reviewedBy = options.reviewedBy
            asset.reviewedAt = new Date().toISOString()
            asset.enabled = status === 'verified'
            return true
        }),
        setAssetFreshness: vi.fn((symbol: string, lastRefreshedAt: string, isQuarantined: boolean) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.lastRefreshedAt = lastRefreshedAt
            asset.isQuarantined = isQuarantined
            return true
        }),
        setAssetEnabled: vi.fn((symbol: string, enabled: boolean) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.enabled = enabled
            return true
        }),
        setAssetQuarantined: vi.fn((symbol: string, quarantined: boolean) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.isQuarantined = quarantined
            return true
        }),
        removeAsset: vi.fn((symbol: string) => assets.delete(symbol.toUpperCase())),
    },
}))

import {
    assetRegistryService,
    redactCorrelationId,
    resolveIssuerIdentity,
} from '../services/assetRegistryService.js'
import { runWithRequestContext } from '../utils/requestContext.js'

const reconciliationCalls = (spy: MockInstance<any>) =>
    spy.mock.calls.filter(
        ([message]) => typeof message === 'string' && message.startsWith('[ASSET-REGISTRY] reconciliation ')
    )

describe('asset registry reconciliation outcomes (SPR-2026-354)', () => {
    beforeEach(() => {
        assets.clear()
        vi.clearAllMocks()
    })

    describe('redactCorrelationId', () => {
        it('returns a deterministic redacted reference without exposing the raw ID', () => {
            const raw = 'session-secret-correlation-id-12345'
            const refA = redactCorrelationId(raw)
            const refB = redactCorrelationId(raw)

            expect(refA).toMatch(/^corr-[0-9a-f]{8}$/)
            expect(refA).toBe(refB)
            expect(refA).not.toContain(raw)
            expect(refA).not.toContain('12345')
        })

        it('uses active request context correlation ID when not explicitly passed', () => {
            const raw = 'req-correlation-xyz'
            const fromContext = runWithRequestContext({ correlationId: raw }, () => redactCorrelationId())
            expect(fromContext).toBe(redactCorrelationId(raw))
            expect(fromContext).not.toContain(raw)
        })

        it('returns none when no correlation context is available', () => {
            expect(redactCorrelationId()).toBe('none')
        })
    })

    describe('resolveIssuerIdentity', () => {
        it('classifies classic issuer, native XLM, and unknown issuers', () => {
            expect(resolveIssuerIdentity('USDC', TEST_ISSUER)).toEqual({
                issuerIdentity: TEST_ISSUER,
                issuerType: 'classic',
            })
            expect(resolveIssuerIdentity('XLM')).toEqual({
                issuerIdentity: 'native',
                issuerType: 'native',
            })
            expect(resolveIssuerIdentity('MYSTERY')).toEqual({
                issuerIdentity: 'unknown',
                issuerType: 'unknown',
            })
        })

        it('redacts accidental Stellar secret keys passed as issuer identity', () => {
            const resolved = resolveIssuerIdentity('BAD', FAKE_SECRET)
            expect(resolved.issuerIdentity).toBe('[REDACTED]')
            expect(resolved.issuerIdentity).not.toContain(FAKE_SECRET)
        })
    })

    describe('reconcileForPortfolioLoad', () => {
        it('records success with canonical code, issuer identity, and redacted correlationRef', () => {
            assets.set('USDC', {
                symbol: 'USDC',
                name: 'USD Coin',
                issuerAccount: TEST_ISSUER,
                enabled: true,
                isQuarantined: false,
                verificationStatus: 'verified',
                lastRefreshedAt: new Date().toISOString(),
            })
            const rawCorrelation = 'portfolio-load-token-abc'

            const result = assetRegistryService.reconcileForPortfolioLoad('usdc', {
                source: 'portfolio_import',
                correlationId: rawCorrelation,
            })

            expect(result.outcome).toBe('success')
            expect(result.reasonCode).toBe('RECONCILED')
            expect(reconciliationCalls(loggerMock.info)).toEqual([
                ['[ASSET-REGISTRY] reconciliation success', expect.objectContaining({
                    domain: 'asset_registry',
                    source: 'portfolio_import',
                    outcome: 'success',
                    reasonCode: 'RECONCILED',
                    canonicalCode: 'USDC',
                    issuerIdentity: TEST_ISSUER,
                    issuerType: 'classic',
                    correlationRef: redactCorrelationId(rawCorrelation),
                    enabled: true,
                    isQuarantined: false,
                })],
            ])
            expect(inspect(loggerMock.info.mock.calls, { depth: null })).not.toContain(rawCorrelation)
            expect(reconciliationCalls(loggerMock.warn)).toEqual([])
        })

        it('records rejection for unknown, disabled, and quarantined assets', () => {
            assets.set('OFF', {
                symbol: 'OFF',
                name: 'Disabled Asset',
                issuerAccount: TEST_ISSUER,
                enabled: false,
                isQuarantined: false,
                verificationStatus: 'verified',
                lastRefreshedAt: new Date().toISOString(),
            })
            assets.set('QUAR', {
                symbol: 'QUAR',
                name: 'Quarantined Asset',
                issuerAccount: TEST_ISSUER,
                enabled: true,
                isQuarantined: true,
                verificationStatus: 'verified',
                lastRefreshedAt: new Date().toISOString(),
            })

            const unknown = assetRegistryService.reconcileForPortfolioLoad('ghost', { correlationId: 'c1' })
            const disabled = assetRegistryService.reconcileForPortfolioLoad('off', { correlationId: 'c2' })
            const quarantined = assetRegistryService.reconcileForPortfolioLoad('quar', { correlationId: 'c3' })

            expect(unknown).toMatchObject({ outcome: 'rejected', reasonCode: 'ASSET_UNKNOWN' })
            expect(disabled).toMatchObject({ outcome: 'rejected', reasonCode: 'ASSET_DISABLED' })
            expect(quarantined).toMatchObject({ outcome: 'rejected', reasonCode: 'ASSET_QUARANTINED' })

            const payloads = reconciliationCalls(loggerMock.warn).map(([, payload]) => payload)
            expect(payloads).toEqual([
                expect.objectContaining({
                    outcome: 'rejected',
                    reasonCode: 'ASSET_UNKNOWN',
                    canonicalCode: 'GHOST',
                    issuerType: 'unknown',
                    correlationRef: redactCorrelationId('c1'),
                }),
                expect.objectContaining({
                    outcome: 'rejected',
                    reasonCode: 'ASSET_DISABLED',
                    canonicalCode: 'OFF',
                    issuerIdentity: TEST_ISSUER,
                    correlationRef: redactCorrelationId('c2'),
                }),
                expect.objectContaining({
                    outcome: 'rejected',
                    reasonCode: 'ASSET_QUARANTINED',
                    canonicalCode: 'QUAR',
                    issuerIdentity: TEST_ISSUER,
                    correlationRef: redactCorrelationId('c3'),
                }),
            ])
        })

        it('records delisted outcome when an asset is removed or disabled while a portfolio is loading', () => {
            const rawCorrelation = 'load-race-999'

            // Case 1: removed mid-load
            const removed = assetRegistryService.reconcileForPortfolioLoad('GONE', {
                source: 'portfolio_import',
                previouslyListed: true,
                issuerAccount: TEST_ISSUER,
                correlationId: rawCorrelation,
            })
            expect(removed.outcome).toBe('delisted')
            expect(removed.reasonCode).toBe('ASSET_DELISTED_DURING_LOAD')

            // Case 2: disabled mid-load
            assets.set('LATE', {
                symbol: 'LATE',
                name: 'Delisted Mid Load',
                issuerAccount: TEST_ISSUER,
                enabled: false,
                isQuarantined: false,
                verificationStatus: 'verified',
                lastRefreshedAt: new Date().toISOString(),
            })
            const disabled = assetRegistryService.reconcileForPortfolioLoad('LATE', {
                source: 'portfolio_import',
                previouslyListed: true,
                correlationId: rawCorrelation,
            })
            expect(disabled.outcome).toBe('delisted')
            expect(disabled.reasonCode).toBe('ASSET_DELISTED_DURING_LOAD')

            const calls = reconciliationCalls(loggerMock.warn)
            expect(calls).toHaveLength(2)
            expect(calls[0]).toEqual([
                '[ASSET-REGISTRY] reconciliation delisted',
                expect.objectContaining({
                    outcome: 'delisted',
                    reasonCode: 'ASSET_DELISTED_DURING_LOAD',
                    canonicalCode: 'GONE',
                    issuerIdentity: TEST_ISSUER,
                    correlationRef: redactCorrelationId(rawCorrelation),
                }),
            ])
            expect(calls[1]).toEqual([
                '[ASSET-REGISTRY] reconciliation delisted',
                expect.objectContaining({
                    outcome: 'delisted',
                    reasonCode: 'ASSET_DELISTED_DURING_LOAD',
                    canonicalCode: 'LATE',
                    issuerIdentity: TEST_ISSUER,
                    correlationRef: redactCorrelationId(rawCorrelation),
                }),
            ])
            expect(inspect(calls, { depth: null })).not.toContain(rawCorrelation)
        })
    })

    describe('registry lifecycle tracing', () => {
        it('records add success, validation rejection, and conflict rejection without exposing secrets', async () => {
            await expect(
                assetRegistryService.add('bad!', 'Bad Symbol', { issuerAccount: FAKE_SECRET })
            ).rejects.toThrow()

            await assetRegistryService.add('TESTA', 'Test A', { issuerAccount: TEST_ISSUER })

            await expect(
                assetRegistryService.add('TESTA', 'Test A Dup', { issuerAccount: TEST_ISSUER })
            ).rejects.toThrow()

            const serialized = inspect([...loggerMock.info.mock.calls, ...loggerMock.warn.mock.calls], { depth: null })
            expect(serialized).not.toContain(FAKE_SECRET)

            expect(reconciliationCalls(loggerMock.info)).toEqual([
                ['[ASSET-REGISTRY] reconciliation success', expect.objectContaining({
                    source: 'registry_add',
                    outcome: 'success',
                    reasonCode: 'ASSET_ADDED',
                    canonicalCode: 'TESTA',
                    issuerIdentity: TEST_ISSUER,
                })],
            ])
            expect(reconciliationCalls(loggerMock.warn).map(([, p]) => p.reasonCode)).toEqual([
                'ASSET_VALIDATION_FAILED',
                'ASSET_CONFLICT',
            ])
        })

        it('records verification submission, approval, and rejection outcomes', async () => {
            await assetRegistryService.submitForVerification('PEND', 'Pending Token', {
                issuerAccount: TEST_ISSUER,
                submittedBy: 'GSUBMITTER',
            })
            assetRegistryService.approveVerification('PEND', 'GADMIN', 'verified')

            await assetRegistryService.submitForVerification('REJT', 'Rejected Token', {
                issuerAccount: TEST_ISSUER,
                submittedBy: 'GSUBMITTER',
            })
            assetRegistryService.rejectVerification('REJT', 'GADMIN', 'invalid domain')

            const infoReasons = reconciliationCalls(loggerMock.info).map(([, p]) => ({
                code: p.canonicalCode,
                reason: p.reasonCode,
                issuer: p.issuerIdentity,
            }))
            expect(infoReasons).toEqual([
                { code: 'PEND', reason: 'VERIFICATION_SUBMITTED', issuer: TEST_ISSUER },
                { code: 'PEND', reason: 'VERIFICATION_APPROVED', issuer: TEST_ISSUER },
                { code: 'REJT', reason: 'VERIFICATION_SUBMITTED', issuer: TEST_ISSUER },
            ])

            expect(reconciliationCalls(loggerMock.warn)).toEqual([
                ['[ASSET-REGISTRY] reconciliation rejected', expect.objectContaining({
                    source: 'verification_decision',
                    outcome: 'rejected',
                    reasonCode: 'VERIFICATION_REJECTED',
                    canonicalCode: 'REJT',
                    issuerIdentity: TEST_ISSUER,
                })],
            ])
        })
    })
})
