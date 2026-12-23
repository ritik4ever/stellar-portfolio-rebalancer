import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { setAssetFreshnessIfUnchanged } from '../services/assetRegistryFreshness.js'
import type { AssetDbRecord } from '../services/databaseService.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

const state = vi.hoisted(() => ({ db: undefined as any, commit: undefined as any }))
vi.mock('../services/databaseService.js', () => ({ databaseService: {
    getAssetBySymbol: vi.fn(() => {
        const row = state.db.prepare('SELECT * FROM assets WHERE symbol = ?').get('USD')
        if (!row) return undefined
        return {
            registryCreatedAt: row.created_at, registryUpdatedAt: row.updated_at,
            symbol: row.symbol, name: 'Dollar', issuerAccount: row.issuer_account ?? undefined,
            contractAddress: row.contract_address ?? undefined, coingeckoId: row.coingecko_id ?? undefined,
            enabled: row.enabled === 1, isQuarantined: row.is_quarantined === 1,
            lastRefreshedAt: row.last_refreshed_at ?? undefined, verificationStatus: row.verification_status ?? 'verified',
        }
    }),
    setAssetFreshnessIfUnchanged: vi.fn((...args: any[]) => state.commit(...args)),
    listAssets: vi.fn(() => [databaseService.getAssetBySymbol('USD')].filter(Boolean)),
    setAssetFreshness: vi.fn((symbol: string, timestamp: string, quarantined: boolean) => {
        state.db.prepare('UPDATE assets SET last_refreshed_at = ?, is_quarantined = ?, updated_at = ? WHERE symbol = ?')
            .run(timestamp, Number(quarantined), new Date().toISOString(), symbol)
    }),
} }))
vi.mock('../services/issuerMetadataService.js', () => ({ issuerMetadataService: {} }))
vi.mock('../services/assetRegistryValidation.js', () => ({
    AssetRegistryConflictError: class extends Error {}, parseAssetCreatePayload: vi.fn(),
}))
vi.mock('../utils/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }))
vi.mock('../config/featureFlags.js', () => ({ getFeatureFlags: vi.fn() }))
import { assetRegistryService } from '../services/assetRegistryService.js'
import { databaseService } from '../services/databaseService.js'

const old = '2020-01-01T00:00:00.000Z'
const snapshot = (): AssetDbRecord => ({
    registryCreatedAt: old, registryUpdatedAt: old,
    symbol: 'USD', name: 'Dollar', issuerAccount: 'issuer-A', coingeckoId: 'usd-coin',
    enabled: true, isQuarantined: false, lastRefreshedAt: old, verificationStatus: 'verified',
})
const read = () => state.db.prepare('SELECT * FROM assets WHERE symbol = ?').get('USD')

beforeEach(() => {
    state.db = new DatabaseSync(':memory:')
    state.db.exec(`CREATE TABLE assets (
        symbol TEXT PRIMARY KEY, issuer_account TEXT, contract_address TEXT, coingecko_id TEXT,
        enabled INTEGER, is_quarantined INTEGER, last_refreshed_at TEXT, verification_status TEXT, created_at TEXT, updated_at TEXT
    )`)
    state.db.prepare('INSERT INTO assets VALUES (?, ?, NULL, ?, 1, 0, ?, ?, ?, ?)').run('USD', 'issuer-A', 'usd-coin', old, 'verified', old, old)
    state.commit = (expected: AssetDbRecord, timestamp: string, quarantine: boolean) =>
        setAssetFreshnessIfUnchanged(state.db, expected, timestamp, quarantine)
})
afterEach(() => { state.db.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('atomic asset freshness reconciliation', () => {
    it('allows an expired refresh to finish despite a concurrent listing', async () => {
        let respond!: (value: any) => void
        vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { respond = resolve })))
        const pending = assetRegistryService.refreshAssetSource('USD')
        expect(read().is_quarantined).toBe(1)
        expect(assetRegistryService.list()).toEqual([])
        expect(databaseService.setAssetFreshness).not.toHaveBeenCalled()
        respond({ ok: true, json: async () => ({ 'usd-coin': { usd: 1 } }) })
        expect(await pending).toBe(true)
        expect(assetRegistryService.list().map(asset => asset.symbol)).toEqual(['USD'])
    })

    it('does not quarantine a replacement when the preflight snapshot changes', async () => {
        state.commit = (expected: AssetDbRecord, timestamp: string, quarantine: boolean) => {
            state.db.exec("UPDATE assets SET issuer_account = 'issuer-B'")
            return setAssetFreshnessIfUnchanged(state.db, expected, timestamp, quarantine)
        }
        const fetch = vi.fn()
        vi.stubGlobal('fetch', fetch)
        expect(await assetRegistryService.refreshAssetSource('USD')).toBe(false)
        expect(fetch).not.toHaveBeenCalled()
        expect(read().issuer_account).toBe('issuer-B')
        expect(read().is_quarantined).toBe(0)
    })

    it('still fails closed if the expiry threshold is crossed during the fetch', async () => {
        const now = Date.now()
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
        state.db.prepare('UPDATE assets SET last_refreshed_at = ?').run(new Date(now - 7 * 24 * 60 * 60 * 1000 + 1).toISOString())
        let respond!: (value: any) => void
        vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { respond = resolve })))
        const pending = assetRegistryService.refreshAssetSource('USD')
        clock.mockReturnValue(now + 2)
        expect(assetRegistryService.list()).toEqual([])
        const quarantined = read()
        respond({ ok: true, json: async () => ({ 'usd-coin': { usd: 1 } }) })
        expect(await pending).toBe(false)
        expect(read()).toEqual(quarantined)
    })

    it('updates an unchanged identity and clears quarantine on a successful refresh', async () => {
        state.db.exec('UPDATE assets SET is_quarantined = 1')
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ 'usd-coin': { usd: 1 } }) }))
        expect(await assetRegistryService.refreshAssetSource('USD')).toBe(true)
        expect(read().is_quarantined).toBe(0)
        expect(read().last_refreshed_at).not.toBe(old)
    })

    it.each([
        ['different issuer for the same code', "UPDATE assets SET issuer_account = 'issuer-B'"],
        ['different contract', "UPDATE assets SET issuer_account = NULL, contract_address = 'contract-B'"],
        ['changed source for the same issuer', "UPDATE assets SET coingecko_id = 'different-source'"],
        ['disabled asset', 'UPDATE assets SET enabled = 0'],
        ['explicit quarantine', "UPDATE assets SET is_quarantined = 1, updated_at = '2099-01-01T00:00:00.000Z'"],
        ['rejected verification', "UPDATE assets SET verification_status = 'rejected'"],
        ['newer accepted refresh', "UPDATE assets SET last_refreshed_at = '2026-12-23T12:00:00.000Z'"],
        ['removed asset', 'DELETE FROM assets'],
        ['same-identity replacement', "UPDATE assets SET created_at = '2026-12-23T12:00:00.000Z'"],
        ['policy restored after a later change', "UPDATE assets SET updated_at = '2026-12-23T12:00:00.000Z'"],
    ])('discards a successful in-flight response after %s', async (_label, mutation) => {
        let respond!: (value: any) => void
        vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { respond = resolve })))
        const pending = assetRegistryService.refreshAssetSource('USD')
        state.db.exec(mutation)
        const expected = read()
        respond({ ok: true, json: async () => ({ 'usd-coin': { usd: 1 } }) })
        expect(await pending).toBe(false)
        expect(read()).toEqual(expected)
    })

    it('does not quarantine a replacement when the old issuer refresh fails', async () => {
        let reject!: (reason: Error) => void
        vi.stubGlobal('fetch', vi.fn(() => new Promise((_resolve, fail) => { reject = fail })))
        const pending = assetRegistryService.refreshAssetSource('USD')
        state.db.exec("UPDATE assets SET issuer_account = 'issuer-B'")
        const expected = read()
        reject(new Error('source unavailable'))
        expect(await pending).toBe(false)
        expect(read()).toEqual(expected)
    })

    it('still quarantines an unchanged expired entry on refresh failure', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('source unavailable')))
        expect(await assetRegistryService.refreshAssetSource('USD')).toBe(false)
        expect(read().is_quarantined).toBe(1)
        expect(read().last_refreshed_at).toBe(old)
    })

    it('binds both null identities and parameterized symbols without updating other rows', () => {
        const before = read()
        expect(setAssetFreshnessIfUnchanged(state.db, { ...snapshot(), symbol: "USD' OR 1=1 --" }, 'new', false)).toBe(false)
        expect(setAssetFreshnessIfUnchanged(state.db, { ...snapshot(), issuerAccount: undefined }, 'new', false)).toBe(false)
        expect(read()).toEqual(before)
        state.db.exec('UPDATE assets SET issuer_account = NULL, verification_status = NULL')
        expect(setAssetFreshnessIfUnchanged(state.db, { ...snapshot(), issuerAccount: undefined }, 'new', false)).toBe(true)
    })
})
