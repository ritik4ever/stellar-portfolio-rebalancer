import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

describe('assetRegistryService Unit Tests', () => {
    let testDbPath: string
    let databaseService: any
    let assetRegistryService: any
    const envBackup = { ...process.env }

    beforeEach(async () => {
        const testDir = join(tmpdir(), `stellar-service-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        mkdirSync(testDir, { recursive: true })
        testDbPath = join(testDir, 'assets-test.db')

        vi.resetModules()
        process.env = { ...envBackup }
        delete process.env.DATABASE_URL
        process.env.DB_PATH = testDbPath
        process.env.ENABLE_DEMO_DB_SEED = 'false'

        const dbModule = await import('../services/databaseService.js')
        databaseService = dbModule.databaseService
        const registryModule = await import('../services/assetRegistryService.js')
        assetRegistryService = registryModule.assetRegistryService
    })

    afterEach(() => {
        if (databaseService) {
            databaseService.close()
        }
        process.env = envBackup
        if (testDbPath) {
            const dir = join(testDbPath, '..')
            if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
        }
    })

    describe('isAssetStale & isAssetQuarantineExpired', () => {
        it('identifies undefined/never refreshed as stale and quarantine expired', () => {
            expect(assetRegistryService.isAssetStale(undefined)).toBe(true)
            expect(assetRegistryService.isAssetQuarantineExpired(undefined)).toBe(true)
        })

        it('identifies fresh timestamps correctly', () => {
            const nowIso = new Date().toISOString()
            expect(assetRegistryService.isAssetStale(nowIso)).toBe(false)
            expect(assetRegistryService.isAssetQuarantineExpired(nowIso)).toBe(false)
        })

        it('identifies stale and quarantine-expired timestamps correctly based on elapsed time', () => {
            // 25 hours ago is stale (policy 24h)
            const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
            expect(assetRegistryService.isAssetStale(staleTime)).toBe(true)
            expect(assetRegistryService.isAssetQuarantineExpired(staleTime)).toBe(false)

            // 8 days ago is quarantined (policy 7d)
            const quarantineTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            expect(assetRegistryService.isAssetStale(quarantineTime)).toBe(true)
            expect(assetRegistryService.isAssetQuarantineExpired(quarantineTime)).toBe(true)
        })
    })

    describe('checkAndApplyAutoQuarantine', () => {
        it('automatically quarantines asset when quarantine threshold is reached', () => {
            // Add a test asset
            databaseService.addAsset('TST', 'Test Asset', { coingeckoId: 'test-asset' })
            
            // Set its freshness to 8 days ago
            const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            databaseService.setAssetFreshness('TST', oldTime, false)

            const rawAsset = databaseService.getAssetBySymbol('TST')!
            expect(rawAsset.isQuarantined).toBe(false)

            // Applying auto quarantine check
            const processed = assetRegistryService.checkAndApplyAutoQuarantine(rawAsset)
            expect(processed.isQuarantined).toBe(true)
            expect(processed.stale).toBe(true)

            // Verify it was updated in the DB
            const dbAsset = databaseService.getAssetBySymbol('TST')!
            expect(dbAsset.isQuarantined).toBe(true)
        })
    })

    describe('refreshAssetSource', () => {
        it('refreshes successfully and resets quarantine flag', async () => {
            // XLM is already seeded by default!
            
            // Set as quarantined initially
            databaseService.setAssetFreshness('XLM', new Date(0).toISOString(), true)

            // Mock fetch to succeed
            const mockFetch = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ stellar: { usd: 0.12 } })
            })
            global.fetch = mockFetch

            const success = await assetRegistryService.refreshAssetSource('XLM')
            expect(success).toBe(true)

            const asset = assetRegistryService.getBySymbol('XLM')!
            expect(asset.isQuarantined).toBe(false)
            expect(asset.stale).toBe(false)
            expect(asset.lastRefreshedAt).toBeDefined()
        })

        it('quarantines asset if fetch fails and last refreshed is too old', async () => {
            databaseService.addAsset('BAD', 'Bad Coin', { coingeckoId: 'bad-coin' })
            
            // Set last refreshed to 8 days ago
            const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            databaseService.setAssetFreshness('BAD', oldTime, false)

            // Mock fetch to fail
            const mockFetch = vi.fn().mockResolvedValue({
                ok: false,
                status: 500,
                statusText: 'Internal Error'
            })
            global.fetch = mockFetch

            const success = await assetRegistryService.refreshAssetSource('BAD')
            expect(success).toBe(false)

            const asset = assetRegistryService.getBySymbol('BAD')
            // Since it is quarantined and enabledOnly is true, it shouldn't show up in default getBySymbol list/filter
            // Let's verify it directly in the DB
            const dbAsset = databaseService.getAssetBySymbol('BAD')!
            expect(dbAsset.isQuarantined).toBe(true)
        })

        it('stops cleanly and returns delisted when asset is removed mid-flight during fetch', async () => {
            databaseService.addAsset('RUG', 'Rug Token', { coingeckoId: 'rug-token' })
            const freshnessSpy = vi.spyOn(databaseService, 'setAssetFreshness')

            const mockFetch = vi.fn().mockImplementation(async () => {
                // Simulate concurrent admin delisting while upstream fetch is in flight
                databaseService.removeAsset('RUG')
                return {
                    ok: true,
                    json: async () => ({ 'rug-token': { usd: 0.01 } })
                }
            })

            const result = await assetRegistryService.reconcileAssetSource('RUG', {
                fetchFn: mockFetch,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(result.state).toBe('delisted')
            expect(result.reason).toBe('ASSET_DELISTED')
            expect(result.refreshed).toBe(false)
            expect(result.wrote).toBe(false)
            expect(result.retryable).toBe(false)
            expect(freshnessSpy).not.toHaveBeenCalled()
            expect(databaseService.getAssetBySymbol('RUG')).toBeUndefined()
        })

        it('returns delisted when setAssetFreshness reports 0 rows updated (TOCTOU race)', async () => {
            databaseService.addAsset('RACE', 'Race Token', { coingeckoId: 'race-token' })
            vi.spyOn(databaseService, 'setAssetFreshness').mockReturnValueOnce(false)

            const mockFetch = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ 'race-token': { usd: 1.25 } })
            })

            const result = await assetRegistryService.reconcileAssetSource('RACE', {
                fetchFn: mockFetch,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(result.state).toBe('delisted')
            expect(result.reason).toBe('ASSET_DELISTED')
            expect(result.refreshed).toBe(false)
            expect(result.wrote).toBe(false)
        })

        it('cancels bounded retries immediately when asset is delisted between attempts', async () => {
            databaseService.addAsset('DROP', 'Drop Token', { coingeckoId: 'drop-token' })
            const freshnessSpy = vi.spyOn(databaseService, 'setAssetFreshness')

            const mockFetch = vi.fn().mockResolvedValue({
                ok: false,
                status: 503,
                statusText: 'Service Unavailable'
            })

            const result = await assetRegistryService.reconcileAssetSource('DROP', {
                fetchFn: mockFetch,
                maxAttempts: 3,
                retryDelayMs: 10,
                sleep: async () => {
                    // Asset removed while waiting for retry backoff
                    databaseService.removeAsset('DROP')
                }
            })

            expect(result.state).toBe('delisted')
            expect(result.reason).toBe('ASSET_DELISTED')
            expect(result.refreshed).toBe(false)
            expect(result.wrote).toBe(false)
            expect(mockFetch).toHaveBeenCalledTimes(1)
            expect(freshnessSpy).not.toHaveBeenCalled()
        })

        it('retries transient failures up to maxAttempts and commits freshness once', async () => {
            databaseService.addAsset('FLAKY', 'Flaky Token', { coingeckoId: 'flaky-token' })
            const freshnessSpy = vi.spyOn(databaseService, 'setAssetFreshness')
            const sleepSpy = vi.fn(async () => {})

            const mockFetch = vi.fn()
                .mockResolvedValueOnce({
                    ok: false,
                    status: 503,
                    statusText: 'Service Unavailable'
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ 'flaky-token': { usd: 2.5 } })
                })

            const committedSymbols = new Set<string>()
            const first = await assetRegistryService.reconcileAssetSource('FLAKY', {
                fetchFn: mockFetch,
                maxAttempts: 3,
                retryDelayMs: 5,
                sleep: sleepSpy,
                committedSymbols
            })

            expect(first.state).toBe('reconciled')
            expect(first.reason).toBe('REFRESHED')
            expect(first.refreshed).toBe(true)
            expect(first.wrote).toBe(true)
            expect(first.attempts).toBe(2)
            expect(sleepSpy).toHaveBeenCalledTimes(1)
            expect(freshnessSpy).toHaveBeenCalledTimes(1)

            // Re-running with the same committedSymbols set must not duplicate the write
            const replay = await assetRegistryService.reconcileAssetSource('FLAKY', {
                fetchFn: mockFetch,
                maxAttempts: 3,
                sleep: sleepSpy,
                committedSymbols
            })

            expect(replay.state).toBe('reconciled')
            expect(replay.reason).toBe('ALREADY_COMMITTED')
            expect(replay.wrote).toBe(false)
            expect(replay.alreadyCommitted).toBe(true)
            expect(freshnessSpy).toHaveBeenCalledTimes(1)
            expect(mockFetch).toHaveBeenCalledTimes(2)
        })

        it('fails fast without retrying on non-retryable missing upstream listing', async () => {
            databaseService.addAsset('GONE', 'Gone Token', { coingeckoId: 'gone-token' })
            const sleepSpy = vi.fn(async () => {})
            const mockFetch = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({})
            })

            const result = await assetRegistryService.reconcileAssetSource('GONE', {
                fetchFn: mockFetch,
                maxAttempts: 3,
                sleep: sleepSpy
            })

            expect(result.state).toBe('failed')
            expect(result.reason).toBe('SOURCE_NOT_LISTED')
            expect(result.refreshed).toBe(false)
            expect(result.attempts).toBe(1)
            expect(mockFetch).toHaveBeenCalledTimes(1)
            expect(sleepSpy).not.toHaveBeenCalled()
        })

        it('does not duplicate write when an ambiguous DB error happens after commit', async () => {
            databaseService.addAsset('AMBG', 'Ambiguous Token', { coingeckoId: 'ambiguous-token' })
            const originalSetFreshness = databaseService.setAssetFreshness.bind(databaseService)
            const writeSpy = vi.spyOn(databaseService, 'setAssetFreshness').mockImplementationOnce((sym, ts, q) => {
                // Commit actually succeeds in SQLite, then connection error is thrown
                originalSetFreshness(sym, ts, q)
                throw new Error('connection reset after commit')
            })

            const fixedNow = Date.parse('2026-12-22T12:00:00.000Z')
            const mockFetch = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ 'ambiguous-token': { usd: 4.2 } })
            })

            const result = await assetRegistryService.reconcileAssetSource('AMBG', {
                fetchFn: mockFetch,
                now: () => fixedNow,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(result.state).toBe('reconciled')
            expect(result.reason).toBe('ALREADY_COMMITTED')
            expect(result.alreadyCommitted).toBe(true)
            expect(result.refreshed).toBe(true)
            expect(writeSpy).toHaveBeenCalledTimes(1)
        })

        it('returns explicit unknown state and stops retrying on unconfirmed DB write error', async () => {
            databaseService.addAsset('UNKW', 'Unknown Token', { coingeckoId: 'unknown-token' })
            const writeSpy = vi.spyOn(databaseService, 'setAssetFreshness').mockImplementation(() => {
                throw new Error('SQLITE_BUSY: database is locked')
            })

            const mockFetch = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ 'unknown-token': { usd: 3.1 } })
            })

            const result = await assetRegistryService.reconcileAssetSource('UNKW', {
                fetchFn: mockFetch,
                maxAttempts: 3,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(result.state).toBe('unknown')
            expect(result.reason).toBe('WRITE_OUTCOME_UNKNOWN')
            expect(result.refreshed).toBe(false)
            expect(result.wrote).toBe(false)
            expect(result.retryable).toBe(false)
            expect(writeSpy).toHaveBeenCalledTimes(1)
            expect(mockFetch).toHaveBeenCalledTimes(1)
        })

        it('skips redundant quarantine write when asset is already quarantined', async () => {
            databaseService.addAsset('OLDQ', 'Old Quarantined', { coingeckoId: 'old-quarantined' })
            databaseService.setAssetFreshness('OLDQ', new Date(0).toISOString(), true)
            const writeSpy = vi.spyOn(databaseService, 'setAssetFreshness')

            const mockFetch = vi.fn().mockResolvedValue({
                ok: false,
                status: 500,
                statusText: 'Internal Server Error'
            })

            const result = await assetRegistryService.reconcileAssetSource('OLDQ', {
                fetchFn: mockFetch,
                maxAttempts: 2,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(result.state).toBe('quarantined')
            expect(result.reason).toBe('ALREADY_COMMITTED')
            expect(result.alreadyCommitted).toBe(true)
            expect(result.wrote).toBe(false)
            expect(writeSpy).not.toHaveBeenCalled()
        })
    })

    describe('checkAndApplyAutoQuarantine edge cases', () => {
        it('marks reconciliationState as delisted when asset disappears before auto-quarantine write', () => {
            databaseService.addAsset('GHOST', 'Ghost Token', { coingeckoId: 'ghost-token' })
            const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            databaseService.setAssetFreshness('GHOST', oldTime, false)
            const rawAsset = databaseService.getAssetBySymbol('GHOST')!

            // Simulate deletion right before checkAndApplyAutoQuarantine commits
            databaseService.removeAsset('GHOST')
            const processed = assetRegistryService.checkAndApplyAutoQuarantine(rawAsset)

            expect(processed.reconciliationState).toBe('delisted')
            expect(processed.isQuarantined).toBe(false)
        })

        it('marks reconciliationState as unknown when auto-quarantine write throws', () => {
            databaseService.addAsset('ERRQ', 'Error Token', { coingeckoId: 'error-token' })
            const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            databaseService.setAssetFreshness('ERRQ', oldTime, false)
            const rawAsset = databaseService.getAssetBySymbol('ERRQ')!

            vi.spyOn(databaseService, 'setAssetFreshness').mockImplementationOnce(() => {
                throw new Error('disk I/O error')
            })
            const processed = assetRegistryService.checkAndApplyAutoQuarantine(rawAsset)

            expect(processed.reconciliationState).toBe('unknown')
            expect(processed.isQuarantined).toBe(false)
        })
    })

    describe('reconcilePortfolioAssets & refreshAllAssetSources', () => {
        it('reconciles a portfolio containing fresh, duplicate, disabled, quarantined, and delisted assets', async () => {
            databaseService.addAsset('DIS', 'Disabled Coin', { coingeckoId: 'disabled-coin' })
            databaseService.setAssetEnabled('DIS', false)

            databaseService.addAsset('QRN', 'Quarantined Coin', { coingeckoId: 'quarantined-coin' })
            databaseService.setAssetFreshness('QRN', new Date(0).toISOString(), true)

            databaseService.addAsset('DELISTED', 'Delisted Coin', { coingeckoId: 'delisted-coin' })
            databaseService.removeAsset('DELISTED')

            const readSpy = vi.spyOn(databaseService, 'getAssetBySymbol')
            const result = await assetRegistryService.reconcilePortfolioAssets(
                ['xlm', 'XLM', 'DIS', 'QRN', 'DELISTED'],
                { retryDelayMs: 0, sleep: async () => {} }
            )

            expect(result.status).toBe('degraded')
            expect(result.safeToTrade).toBe(false)
            expect(result.activeSymbols).toEqual(['XLM'])
            expect(result.disabledSymbols).toEqual(['DIS'])
            expect(result.quarantinedSymbols).toEqual(['QRN'])
            expect(result.delistedSymbols).toEqual(['DELISTED'])
            expect(result.unknownSymbols).toEqual([])
            // Duplicate xlm/XLM must only be read once
            const xlmReads = readSpy.mock.calls.filter(([sym]) => String(sym).toUpperCase() === 'XLM')
            expect(xlmReads).toHaveLength(1)
        })

        it('recovers from transient read error via bounded retry and reports unknown when exhausted', async () => {
            const originalGet = databaseService.getAssetBySymbol.bind(databaseService)
            let calls = 0
            vi.spyOn(databaseService, 'getAssetBySymbol').mockImplementation((sym: string) => {
                calls++
                if (sym === 'XLM' && calls === 1) {
                    throw new Error('transient sqlite busy')
                }
                if (sym === 'BROKEN') {
                    throw new Error('persistent read failure')
                }
                return originalGet(sym)
            })

            const result = await assetRegistryService.reconcilePortfolioAssets(
                ['XLM', 'BROKEN'],
                { maxAttempts: 2, retryDelayMs: 0, sleep: async () => {} }
            )

            expect(result.status).toBe('unknown')
            expect(result.safeToTrade).toBe(false)
            expect(result.activeSymbols).toEqual(['XLM'])
            expect(result.assets.XLM.attempts).toBe(2)
            expect(result.unknownSymbols).toEqual(['BROKEN'])
            expect(result.assets.BROKEN.reason).toBe('READ_ERROR')
            expect(result.assets.BROKEN.attempts).toBe(2)
        })

        it('reports delisted cleanly in refreshAllAssetSources when an asset is removed mid-batch', async () => {
            databaseService.addAsset('MID', 'Mid Batch', { coingeckoId: 'mid-batch' })
            const mockFetch = vi.fn().mockImplementation(async (url: string) => {
                if (url.includes('bitcoin')) {
                    // Remove MID while refreshing an earlier asset (alphabetical: BTC, ETH, MID, USDC, XLM)
                    databaseService.removeAsset('MID')
                    return { ok: true, json: async () => ({ bitcoin: { usd: 90000 } }) }
                }
                if (url.includes('stellar')) {
                    return { ok: true, json: async () => ({ stellar: { usd: 0.12 } }) }
                }
                if (url.includes('ethereum')) {
                    return { ok: true, json: async () => ({ ethereum: { usd: 3000 } }) }
                }
                return { ok: true, json: async () => ({ 'usd-coin': { usd: 1 } }) }
            })

            const results = await assetRegistryService.refreshAllAssetSources({
                fetchFn: mockFetch,
                retryDelayMs: 0,
                sleep: async () => {}
            })

            expect(results.XLM.success).toBe(true)
            expect(results.XLM.state).toBe('reconciled')
            expect(results.MID.success).toBe(false)
            expect(results.MID.state).toBe('delisted')
            expect(results.MID.reason).toBe('ASSET_DELISTED')
            expect(results.MID.wrote).toBe(false)
            expect(results.MID.attempts).toBe(0)
        })
    })
})
