import { databaseService } from './databaseService.js'
import { portfolioStorage } from './portfolioStorage.js'

/**
 * Shared lookup behind `GET /portfolio/share/:hash` and its Open Graph card
 * (`.../og.png`), so both surfaces render from exactly the same snapshot and
 * both honour a revoked share link.
 */

export const PUBLIC_SHARE_CACHE_CONTROL = 'no-cache, must-revalidate'
export const PUBLIC_SHARE_REVOKED_CACHE_CONTROL = 'no-store'

export interface PublicShareView {
    portfolio: {
        id: string
        name?: string
        allocations: Record<string, number>
        totalValue: number
        threshold: number
        lastRebalance: string
        createdAt: string
    }
    owner: {
        /** Masked owner address; the full address never leaves the backend. */
        address: string
    }
    sharedAt: string
    scope: 'read_only'
    expiresAt: string | null
}

export type PublicShareLookup =
    | { status: 'ok'; view: PublicShareView }
    | { status: 'not_found' }
    | { status: 'revoked' }
    | { status: 'expired'; expiredAt: string }

export interface PublicShareBoundaryResponse {
    httpStatus: 200 | 404 | 410
    cacheControl: string
    lookup: PublicShareLookup
}

export function maskOwnerAddress(address: string): string {
    if (typeof address !== 'string') return ''
    return address.length > 10 ? `${address.slice(0, 4)}...${address.slice(-4)}` : address
}

export async function getPublicShareView(hash: string): Promise<PublicShareLookup> {
    const share = databaseService.getPublicShareByHash(hash) as
        | {
              hash: string
              portfolioId: string
              userAddress: string
              active: boolean
              createdAt: string
              expiresAt?: string | null
          }
        | undefined
    if (!share) return { status: 'not_found' }
    if (!share.active) return { status: 'revoked' }

    if (share.expiresAt) {
        const expiryMs = Date.parse(share.expiresAt)
        if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
            return { status: 'expired', expiredAt: share.expiresAt }
        }
    }

    const portfolio = await portfolioStorage.getPortfolio(share.portfolioId)
    if (!portfolio) return { status: 'not_found' }

    // The share may have been revoked while the asynchronous portfolio load was in flight.
    const currentShare = databaseService.getPublicShareByHash(hash)
    if (!currentShare) return { status: 'not_found' }
    if (!currentShare.active) return { status: 'revoked' }

    return {
        status: 'ok',
        view: {
            portfolio: {
                id: share.portfolioId,
                name: portfolio.name,
                allocations: portfolio.allocations,
                totalValue: portfolio.totalValue,
                threshold: portfolio.threshold,
                lastRebalance: portfolio.lastRebalance,
                createdAt: portfolio.createdAt,
            },
            owner: { address: maskOwnerAddress(share.userAddress) },
            sharedAt: share.createdAt,
            scope: 'read_only',
            expiresAt: share.expiresAt ?? null,
        },
    }
}

/**
 * Canonical boundary response for public share token lookups. Always validates
 * live revocation and expiry state from storage and pairs the result with
 * cache-control headers that prevent caches from serving a revoked or expired
 * share URL.
 */
export async function resolvePublicShareBoundaryResponse(
    hash: string,
): Promise<PublicShareBoundaryResponse> {
    const lookup = await getPublicShareView(hash)
    if (lookup.status === 'revoked' || lookup.status === 'expired') {
        return {
            httpStatus: 410,
            cacheControl: PUBLIC_SHARE_REVOKED_CACHE_CONTROL,
            lookup,
        }
    }
    if (lookup.status === 'not_found') {
        return {
            httpStatus: 404,
            cacheControl: PUBLIC_SHARE_REVOKED_CACHE_CONTROL,
            lookup,
        }
    }
    return {
        httpStatus: 200,
        cacheControl: PUBLIC_SHARE_CACHE_CONTROL,
        lookup,
    }
}