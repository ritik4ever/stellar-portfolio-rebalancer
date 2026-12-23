import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Keypair } from '@stellar/stellar-sdk'
import { runWithRequestContext } from '../utils/requestContext.js'

const keypair = Keypair.random()
const ISSUER_G = keypair.publicKey()
const ISSUER_S = keypair.secret()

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

interface StoredAsset {
    symbol: string
    name: string
    issuerAccount?: string
    contractAddress?: string
    enabled: boolean
    lastRefreshedAt?: string
    isQuarantined: boolean
    verificationStatus: 'pending' | 'verified' | 'rejected'
}

const assets = new Map<string, StoredAsset>()

vi.mock('../services/databaseService.js', () => ({
    databaseService: {
        getAssetBySymbol: vi.fn((symbol: string) => assets.get(symbol.toUpperCase())),
        listAssets: vi.fn(() => [...assets.values()]),
        listAssetsByVerificationStatus: vi.fn((status: string) =>
            [...assets.values()].filter((a) => a.verificationStatus === status),
        ),
        addAsset: vi.fn((symbol: string, name: string, options: any = {}) => {
            const status = options.verificationStatus ?? 'verified'
            assets.set(symbol.toUpperCase(), {
                symbol: symbol.toUpperCase(),
                name,
                issuerAccount: options.issuerAccount,
                contractAddress: options.contractAddress,
                enabled: status === 'verified',
                lastRefreshedAt: new Date().toISOString(),
                isQuarantined: false,
                verificationStatus: status,
            })
            return true
        }),
        setAssetVerification: vi.fn((symbol: string, status: any) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.verificationStatus = status
            asset.enabled = status === 'verified'
            return true
        }),
        setAssetFreshness: vi.fn(),
        removeAsset: vi.fn((symbol: string) => assets.delete(symbol.toUpperCase())),
        setAssetEnabled: vi.fn((symbol: string, enabled: boolean) => {
            const asset = assets.get(symbol.toUpperCase())
            if (!asset) return false
            asset.enabled = enabled
            return true
        }),
        setAssetQuarantined: vi.fn(),
    },
}))

import { logger } from '../utils/logger.js'
import {
    assetRegistryService,
    redactCorrelationId,
    resolveIssuerIdentity,
} from '../services/assetRegistryService.js'

const outcomeRecords = () =>
    [logger.info, logger.warn]
        .flatMap((fn) => (fn as any).mock.calls)
        .map(([record]) => record)
        .filter((record) => record?.event === 'asset_registry_reconciliation')

describe('asset registry reconciliation outcome tracing', () => {
    beforeEach(() => {
        assets.clear()
        vi.clearAllMocks()
    })

    it('redacts correlation IDs into deterministic references', () => {
        const raw = 'corr-secret-request-123'
        const ref = redactCorrelationId(raw)
        expect(ref).toMatch(/^corr-[0-9a-f]{8}$/)
        expect(ref).not.toContain(raw)
        expect(ref).toBe(redactCorrelationId(raw))
        expect(redactCorrelationId(undefined)).toBe('none')
    })

    it('classifies issuer identity and masks secret keys', () => {
        expect(resolveIssuerIdentity(ISSUER_G)).toEqual({
            issuerIdentity: ISSUER_G,
            issuerType: 'classic',
        })
        expect(resolveIssuerIdentity('XLM')).toEqual({
            issuerIdentity: 'native',
            issuerType: 'native',
        })
        expect(resolveIssuerIdentity(ISSUER_S)).toEqual({
            issuerIdentity: '[REDACTED]',
            issuerType: 'unknown',
        })
    })

    it('records success with canonical code and issuer for a valid portfolio load', () => {
        assets.set('USD', {
            symbol: 'USD',
            name: 'Dollar',
            issuerAccount: ISSUER_G,
            enabled: true,
            lastRefreshedAt: new Date().toISOString(),
            isQuarantined: false,
            verificationStatus: 'verified',
        })

        runWithRequestContext({ correlationId: 'raw-cid-1' }, () => {
            const result = assetRegistryService.reconcileForPortfolioLoad('usd')
            expect(result.status).toBe('success')
        })

        const records = outcomeRecords()
        expect(records).toHaveLength(1)
        expect(records[0]).toMatchObject({
            outcome: 'success',
            reasonCode: 'PORTFOLIO_LOAD_RECONCILED',
            canonicalCode: 'USD',
            issuerIdentity: ISSUER_G,
            issuerType: 'classic',
            correlationRef: redactCorrelationId('raw-cid-1'),
        })
        expect(JSON.stringify(records[0])).not.toContain('raw-cid-1')
    })

    it('records rejection for an unknown asset code', () => {
        runWithRequestContext({ correlationId: 'raw-cid-2' }, () => {
            expect(assetRegistryService.reconcileForPortfolioLoad('NOPE').status).toBe('rejected')
        })
        expect(outcomeRecords()[0]).toMatchObject({
            outcome: 'rejected',
            reasonCode: 'ASSET_UNKNOWN',
            canonicalCode: 'NOPE',
            issuerType: 'unknown',
            correlationRef: redactCorrelationId('raw-cid-2'),
        })
    })

    it('records delisting when a previously listed asset disappears mid-load', () => {
        assets.set('OLD', {
            symbol: 'OLD',
            name: 'Old Asset',
            issuerAccount: ISSUER_G,
            enabled: true,
            lastRefreshedAt: new Date().toISOString(),
            isQuarantined: false,
            verificationStatus: 'verified',
        })
        assets.delete('OLD')

        runWithRequestContext({ correlationId: 'raw-cid-3' }, () => {
            expect(
                assetRegistryService.reconcileForPortfolioLoad('OLD', { previouslyListed: true }).status,
            ).toBe('delisted')
        })
        expect(outcomeRecords()[0]).toMatchObject({
            outcome: 'delisted',
            reasonCode: 'ASSET_DELISTED_DURING_LOAD',
            canonicalCode: 'OLD',
            issuerIdentity: 'none',
            correlationRef: redactCorrelationId('raw-cid-3'),
        })
    })

    it('traces verification decisions and removal without changing results', async () => {
        await assetRegistryService.submitForVerification('NEW', 'New Asset', {
            issuerAccount: ISSUER_G,
            submittedBy: 'submitter',
        })
        expect(outcomeRecords().at(-1)).toMatchObject({
            outcome: 'success',
            reasonCode: 'SUBMITTED_FOR_VERIFICATION',
            canonicalCode: 'NEW',
        })

        expect(() => assetRegistryService.approveVerification('NEW', 'admin')).not.toThrow()
        expect(outcomeRecords().at(-1)).toMatchObject({
            outcome: 'success',
            reasonCode: 'ISSUER_VERIFIED',
        })

        expect(assetRegistryService.remove('NEW')).toBe(true)
        expect(outcomeRecords().at(-1)).toMatchObject({
            outcome: 'delisted',
            reasonCode: 'ASSET_REMOVED',
        })
    })
})
