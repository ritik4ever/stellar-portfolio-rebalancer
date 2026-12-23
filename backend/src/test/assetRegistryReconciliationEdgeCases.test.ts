/**
 * Isolated edge-case tests for asset registry reconciliation (SPR-2026-355).
 *
 * Covers:
 *  - Canonical code shared by multiple Stellar issuers (no silent overwrite,
 *    no duplicate registry entries, no duplicate backfill side effects).
 *  - Asset delisted (removed or disabled) while a portfolio is loading
 *    (fail-closed validation, no partial allocations, no duplicate effects).
 *
 * Uses deterministic synthetic testnet-style keypairs and an in-memory
 * databaseService mock — no live network calls or funds.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { Keypair } from '@stellar/stellar-sdk'

const ISSUER_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey()
const ISSUER_B = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey()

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

const schedulePriceHistoryBackfill = vi.hoisted(() => vi.fn())

vi.mock('../utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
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
        getAssetBySymbol: vi.fn((symbol: string) => assets.get(symbol.trim().toUpperCase())),
        listAssets: vi.fn((enabledOnly = true) =>
            [...assets.values()].filter(a => (enabledOnly ? a.enabled && !a.isQuarantined : true)),
        ),
        listAssetsByVerificationStatus: vi.fn((status: string) =>
            [...assets.values()].filter(a => a.verificationStatus === status),
        ),
        addAsset: vi.fn((symbol: string, name: string, options: Record<string, any> = {}) => {
            const key = symbol.trim().toUpperCase()
            const status = options.verificationStatus ?? 'verified'
            assets.set(key, {
                symbol: key,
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
            const asset = assets.get(symbol.trim().toUpperCase())
            if (!asset) return false
            asset.verificationStatus = status
            asset.verificationNotes = options.notes
            asset.reviewedBy = options.reviewedBy
            asset.reviewedAt = new Date().toISOString()
            asset.enabled = status === 'verified'
            return true
        }),
        setAssetFreshness: vi.fn((symbol: string, lastRefreshedAt: string, isQuarantined: boolean) => {
            const asset = assets.get(symbol.trim().toUpperCase())
            if (!asset) return false
            asset.lastRefreshedAt = lastRefreshedAt
            asset.isQuarantined = isQuarantined
            return true
        }),
        setAssetEnabled: vi.fn((symbol: string, enabled: boolean) => {
            const asset = assets.get(symbol.trim().toUpperCase())
            if (!asset) return false
            asset.enabled = enabled
            return true
        }),
        setAssetQuarantined: vi.fn((symbol: string, quarantined: boolean) => {
            const asset = assets.get(symbol.trim().toUpperCase())
            if (!asset) return false
            asset.isQuarantined = quarantined
            return true
        }),
        removeAsset: vi.fn((symbol: string) => assets.delete(symbol.trim().toUpperCase())),
        recordAdminAuditEntry: vi.fn(),
        hasFullConsent: vi.fn(() => true),
    },
}))

vi.mock('../middleware/auth.js', () => ({
    requireAdmin: (req: any, _res: any, next: any) => {
        req.adminPublicKey = 'GADMINPUBLICKEY'
        next()
    },
}))

vi.mock('../middleware/requireJwt.js', () => ({
    requireJwt: (req: any, _res: any, next: any) => {
        req.user = { address: 'GSUBMITTERADDRESS' }
        next()
    },
    requireJwtWhenEnabled: (_req: any, _res: any, next: any) => next(),
}))

vi.mock('../middleware/idempotency.js', () => ({
    idempotencyMiddleware: (_req: any, _res: any, next: any) => next(),
}))

vi.mock('../middleware/rateLimit.js', () => ({
    adminRateLimiter: (_req: any, _res: any, next: any) => next(),
    protectedWriteLimiter: [(_req: any, _res: any, next: any) => next()],
}))

vi.mock('../queue/workers/priceHistoryWorker.js', () => ({
    schedulePriceHistoryBackfill,
}))

vi.mock('../services/rateLimitMonitor.js', () => ({
    rateLimitMonitor: { getRateLimitDashboard: vi.fn(() => ({})) },
}))

import { assetRegistryService } from '../services/assetRegistryService.js'
import { AssetRegistryConflictError } from '../services/assetRegistryValidation.js'
import { databaseService } from '../services/databaseService.js'
import { validateAndBuildAllocations } from '../services/portfolioImportService.js'
import { assetsRouter } from '../api/assets.routes.js'

function makeApp() {
    const app = express()
    app.use(express.json())
    app.use('/api', assetsRouter)
    return app
}

function seedVerifiedAsset(symbol: string, issuerAccount?: string) {
    assets.set(symbol, {
        symbol,
        name: `${symbol} Token`,
        issuerAccount,
        enabled: true,
        isQuarantined: false,
        verificationStatus: 'verified',
        lastRefreshedAt: new Date().toISOString(),
    })
}

describe('asset registry reconciliation edge cases (SPR-2026-355)', () => {
    beforeEach(() => {
        assets.clear()
        vi.clearAllMocks()
    })

    describe('canonical code shared by multiple issuers', () => {
        it('rejects adding a second issuer for an existing canonical code without overwriting or duplicating', async () => {
            await assetRegistryService.add('USDC', 'USD Coin Issuer A', { issuerAccount: ISSUER_A })

            await expect(
                assetRegistryService.add('USDC', 'USD Coin Issuer B', { issuerAccount: ISSUER_B })
            ).rejects.toBeInstanceOf(AssetRegistryConflictError)

            expect(databaseService.addAsset).toHaveBeenCalledTimes(1)

            const stored = assetRegistryService.getBySymbol('USDC')
            expect(stored).toMatchObject({
                symbol: 'USDC',
                issuerAccount: ISSUER_A,
                enabled: true,
            })

            const byIssuerA = assetRegistryService.query({ search: ' usdc ', issuer: ` ${ISSUER_A.toLowerCase()} ` })
            const byIssuerB = assetRegistryService.query({ search: 'USDC', issuer: ISSUER_B })
            expect(byIssuerA.total).toBe(1)
            expect(byIssuerA.assets[0]).toMatchObject({ symbol: 'USDC', issuerAccount: ISSUER_A })
            expect(byIssuerB.total).toBe(0)
            expect(byIssuerB.assets).toEqual([])
        })

        it('rejects submitting a second issuer for an existing canonical code without creating a pending duplicate', async () => {
            seedVerifiedAsset('USDC', ISSUER_A)

            await expect(
                assetRegistryService.submitForVerification('USDC', 'Impostor USDC', {
                    issuerAccount: ISSUER_B,
                    submittedBy: 'GSUBMITTERADDRESS',
                })
            ).rejects.toBeInstanceOf(AssetRegistryConflictError)

            expect(databaseService.addAsset).not.toHaveBeenCalled()
            expect(assetRegistryService.listPendingVerifications()).toEqual([])
            expect(assetRegistryService.getBySymbol('USDC')).toMatchObject({
                symbol: 'USDC',
                issuerAccount: ISSUER_A,
                verificationStatus: 'verified',
                enabled: true,
            })
        })

        it('returns 409 on POST /admin/assets for a conflicting issuer and avoids duplicate backfill scheduling', async () => {
            const app = makeApp()

            const first = await request(app)
                .post('/api/admin/assets')
                .send({ symbol: 'USDC', name: 'USD Coin A', issuerAccount: ISSUER_A })
            expect(first.status).toBe(201)
            expect(first.body.data.asset).toMatchObject({ symbol: 'USDC', issuerAccount: ISSUER_A })

            const second = await request(app)
                .post('/api/admin/assets')
                .send({ symbol: 'USDC', name: 'USD Coin B', issuerAccount: ISSUER_B })
            expect(second.status).toBe(409)
            expect(second.body.success).toBe(false)
            expect(second.body.error.code).toBe('ASSET_CONFLICT')

            expect(schedulePriceHistoryBackfill).toHaveBeenCalledTimes(1)
            expect(schedulePriceHistoryBackfill).toHaveBeenCalledWith('USDC')

            const catalogA = await request(app).get('/api/assets').query({ code: 'USDC', issuer: ISSUER_A })
            const catalogB = await request(app).get('/api/assets').query({ code: 'USDC', issuer: ISSUER_B })
            expect(catalogA.status).toBe(200)
            expect(catalogA.body.data.total).toBe(1)
            expect(catalogA.body.data.assets[0].issuerAccount).toBe(ISSUER_A)
            expect(catalogB.status).toBe(200)
            expect(catalogB.body.data.total).toBe(0)
        })

        it('returns 409 on POST /assets/submissions for a conflicting issuer and preserves original asset identity', async () => {
            const app = makeApp()
            seedVerifiedAsset('USDC', ISSUER_A)

            const res = await request(app)
                .post('/api/assets/submissions')
                .send({ symbol: 'USDC', name: 'USD Coin B', issuerAccount: ISSUER_B })

            expect(res.status).toBe(409)
            expect(res.body.success).toBe(false)
            expect(assetRegistryService.getBySymbol('USDC')?.issuerAccount).toBe(ISSUER_A)
            expect(databaseService.addAsset).not.toHaveBeenCalled()
        })
    })

    describe('asset delisted while a portfolio is loading', () => {
        it('fails closed when an asset is removed mid-load and produces no partial allocations or mutations', async () => {
            seedVerifiedAsset('XLM')
            seedVerifiedAsset('DEMO', ISSUER_A)

            // Snapshot confirms both assets were listed before load began
            expect(assetRegistryService.getSymbols(true).sort()).toEqual(['DEMO', 'XLM'])

            // Asset is removed while the portfolio load is in progress
            assetRegistryService.remove('DEMO')

            const result = await validateAndBuildAllocations({
                rows: [
                    { asset: 'XLM', allocation_pct: 60 },
                    { asset: 'DEMO', allocation_pct: 40 },
                ],
                initialRowErrors: [],
            })

            expect('errors' in result).toBe(true)
            expect('allocations' in result).toBe(false)
            if ('errors' in result) {
                expect(result.errors).toEqual(expect.arrayContaining([
                    expect.objectContaining({
                        field: 'asset',
                        message: 'Invalid or unknown asset code: DEMO',
                    }),
                ]))
            }

            expect(databaseService.addAsset).not.toHaveBeenCalled()
            expect(databaseService.setAssetEnabled).not.toHaveBeenCalled()
            expect(databaseService.setAssetVerification).not.toHaveBeenCalled()
        })

        it('fails closed when an asset is disabled mid-load and keeps the remaining catalog intact', async () => {
            seedVerifiedAsset('XLM')
            seedVerifiedAsset('DEMO', ISSUER_A)

            // Asset is disabled while the portfolio load is in progress
            assetRegistryService.setEnabled('DEMO', false)

            const result = await validateAndBuildAllocations({
                rows: [
                    { asset: 'XLM', allocation_pct: 50 },
                    { asset: 'DEMO', allocation_pct: 50 },
                ],
                initialRowErrors: [],
            })

            expect('errors' in result).toBe(true)
            expect('allocations' in result).toBe(false)
            if ('errors' in result) {
                expect(result.errors).toEqual(expect.arrayContaining([
                    expect.objectContaining({
                        field: 'asset',
                        message: 'Asset is disabled: DEMO',
                    }),
                ]))
            }

            const app = makeApp()
            const removedRes = await request(app).get('/api/assets/DEMO')
            const xlmRes = await request(app).get('/api/assets/XLM')
            expect(removedRes.status).toBe(404)
            expect(xlmRes.status).toBe(200)
            expect(xlmRes.body.data.asset.symbol).toBe('XLM')
        })

        it('produces deterministic results on repeated loads after delisting with zero duplicate effects', async () => {
            seedVerifiedAsset('XLM')
            seedVerifiedAsset('DEMO', ISSUER_A)
            assetRegistryService.remove('DEMO')

            const payload = {
                rows: [
                    { asset: 'XLM', allocation_pct: 70 },
                    { asset: 'DEMO', allocation_pct: 30 },
                ],
                initialRowErrors: [],
            }

            const first = await validateAndBuildAllocations(payload)
            const second = await validateAndBuildAllocations(payload)

            expect(first).toEqual(second)
            expect(databaseService.addAsset).not.toHaveBeenCalled()
            expect(databaseService.setAssetVerification).not.toHaveBeenCalled()
            expect(assetRegistryService.getSymbols(true)).toEqual(['XLM'])
        })
    })
})
