import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * `getPublicShareView` backs both `GET /portfolio/share/:hash` and the
 * Open Graph card, so the two modules are swapped for scripted fakes and the
 * service is re-imported per test to keep the mocks isolated.
 */

const OWNER = 'GB7BQ5WE2ZQZ5WJH6EHJ5F6KPRKPTZ5YKJQ5ZQZQZQZQZQZQZQZQZQZQZ'

const shareState: { share: unknown } = { share: undefined }
const portfolioState: { portfolio: unknown; beforeReturn?: () => Promise<void> } = { portfolio: undefined }

async function loadPublicShare(): Promise<typeof import('../services/publicShare.js')> {
    vi.resetModules()
    vi.doMock('../services/databaseService.js', () => ({
        databaseService: {
            getPublicShareByHash: (hash: string) => (hash === 'unknown-hash' ? undefined : shareState.share),
        },
    }))
    vi.doMock('../services/portfolioStorage.js', () => ({
        portfolioStorage: {
            getPortfolio: async (id: string) => {
                if (id === 'missing-portfolio') return null
                await portfolioState.beforeReturn?.()
                return portfolioState.portfolio
            },
        },
    }))
    return import('../services/publicShare.js')
}

describe('maskOwnerAddress', () => {
    it('keeps short strings intact and masks long ones', async () => {
        const { maskOwnerAddress } = await loadPublicShare()

        expect(maskOwnerAddress('GABC')).toBe('GABC')
        expect(maskOwnerAddress('GABCDEFGH1234')).toBe('GABC...1234')
    })

    it('tolerates a missing address', async () => {
        const { maskOwnerAddress } = await loadPublicShare()
        expect(maskOwnerAddress(undefined as unknown as string)).toBe('')
    })
})

describe('getPublicShareView', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        shareState.share = {
            hash: 'abc123',
            portfolioId: 'portfolio-1',
            userAddress: OWNER,
            active: true,
            createdAt: '2024-07-01T00:00:00Z',
        }
        portfolioState.portfolio = {
            id: 'portfolio-1',
            name: 'Alpha Fund',
            allocations: { BTC: 60, XLM: 40 },
            totalValue: 42000,
            threshold: 5,
            lastRebalance: '2024-06-15T00:00:00Z',
            createdAt: '2024-01-10T00:00:00Z',
        }
        portfolioState.beforeReturn = undefined
    })

    it('returns the portfolio snapshot with a masked owner', async () => {
        const { getPublicShareView } = await loadPublicShare()
        const result = await getPublicShareView('abc123')

        expect(result.status).toBe('ok')
        if (result.status !== 'ok') return
        expect(result.view.portfolio.name).toBe('Alpha Fund')
        expect(result.view.portfolio.allocations).toEqual({ BTC: 60, XLM: 40 })
        expect(result.view.portfolio.totalValue).toBe(42000)
        expect(result.view.sharedAt).toBe('2024-07-01T00:00:00Z')
        expect(result.view.owner.address).toBe(`${OWNER.slice(0, 4)}...${OWNER.slice(-4)}`)
        expect(JSON.stringify(result.view)).not.toContain(OWNER)
    })

    it('reports an unknown hash as not found', async () => {
        const { getPublicShareView } = await loadPublicShare()
        expect(await getPublicShareView('unknown-hash')).toEqual({ status: 'not_found' })
    })

    it('reports a revoked share as revoked', async () => {
        shareState.share = { ...(shareState.share as object), active: false }
        const { getPublicShareView } = await loadPublicShare()
        expect(await getPublicShareView('abc123')).toEqual({ status: 'revoked' })
    })

    it('does not return a snapshot when the share is revoked during portfolio loading', async () => {
        let resumePortfolioLoad!: () => void
        let signalPortfolioLoadStarted!: () => void
        const portfolioLoadStarted = new Promise<void>((resolve) => {
            signalPortfolioLoadStarted = resolve
        })
        const portfolioLoadGate = new Promise<void>((resolve) => {
            resumePortfolioLoad = resolve
        })
        portfolioState.beforeReturn = async () => {
            signalPortfolioLoadStarted()
            await portfolioLoadGate
        }

        const { getPublicShareView } = await loadPublicShare()
        const pendingLookup = getPublicShareView('abc123')
        await portfolioLoadStarted
        shareState.share = { ...(shareState.share as object), active: false }
        resumePortfolioLoad()

        expect(await pendingLookup).toEqual({ status: 'revoked' })
    })

    it('reports not found when the shared portfolio disappeared', async () => {
        shareState.share = { ...(shareState.share as object), portfolioId: 'missing-portfolio' }
        const { getPublicShareView } = await loadPublicShare()
        expect(await getPublicShareView('abc123')).toEqual({ status: 'not_found' })
    })
})

describe('resolvePublicShareBoundaryResponse (#2490)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        shareState.share = {
            hash: 'abc123',
            portfolioId: 'portfolio-1',
            userAddress: OWNER,
            active: true,
            createdAt: '2024-07-01T00:00:00Z',
            expiresAt: '2099-01-01T00:00:00Z',
        }
        portfolioState.portfolio = {
            id: 'portfolio-1',
            name: 'Alpha Fund',
            allocations: { BTC: 60, XLM: 40 },
            totalValue: 42000,
            threshold: 5,
            lastRebalance: '2024-06-15T00:00:00Z',
            createdAt: '2024-01-10T00:00:00Z',
        }
    })

    it('preserves owner-approved read-only scope and expiry with revalidating cache headers', async () => {
        const { resolvePublicShareBoundaryResponse, PUBLIC_SHARE_CACHE_CONTROL } = await loadPublicShare()
        const response = await resolvePublicShareBoundaryResponse('abc123')

        expect(response.httpStatus).toBe(200)
        expect(response.cacheControl).toBe(PUBLIC_SHARE_CACHE_CONTROL)
        expect(response.lookup.status).toBe('ok')
        if (response.lookup.status !== 'ok') return
        expect(response.lookup.view.scope).toBe('read_only')
        expect(response.lookup.view.expiresAt).toBe('2099-01-01T00:00:00Z')
        expect(JSON.stringify(response.lookup.view)).not.toContain(OWNER)
    })

    it('rejects a revoked share URL requested from cache with 410 and no-store', async () => {
        const { resolvePublicShareBoundaryResponse, PUBLIC_SHARE_REVOKED_CACHE_CONTROL } = await loadPublicShare()

        // First request succeeds while active.
        const initial = await resolvePublicShareBoundaryResponse('abc123')
        expect(initial.httpStatus).toBe(200)

        // Owner revokes the share; a subsequent request (e.g. from cache) must be rejected.
        shareState.share = { ...(shareState.share as object), active: false }
        const afterRevoke = await resolvePublicShareBoundaryResponse('abc123')
        expect(afterRevoke).toEqual({
            httpStatus: 410,
            cacheControl: PUBLIC_SHARE_REVOKED_CACHE_CONTROL,
            lookup: { status: 'revoked' },
        })
    })

    it('rejects an expired share URL with 410 and no-store', async () => {
        shareState.share = {
            ...(shareState.share as object),
            expiresAt: '2020-01-01T00:00:00Z',
        }
        const { resolvePublicShareBoundaryResponse, PUBLIC_SHARE_REVOKED_CACHE_CONTROL } = await loadPublicShare()
        const response = await resolvePublicShareBoundaryResponse('abc123')

        expect(response).toEqual({
            httpStatus: 410,
            cacheControl: PUBLIC_SHARE_REVOKED_CACHE_CONTROL,
            lookup: { status: 'expired', expiredAt: '2020-01-01T00:00:00Z' },
        })
    })
})