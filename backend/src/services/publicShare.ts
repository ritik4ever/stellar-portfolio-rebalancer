import { databaseService } from './databaseService.js'
import { portfolioStorage } from './portfolioStorage.js'
import {
    reportPublicShareOutcome,
    type PublicShareReasonCode,
    type PublicShareSurface,
} from './publicShareOutcome.js'

/**
 * Shared lookup behind `GET /portfolio/share/:hash` and its Open Graph card
 * (`.../og.png`), so both surfaces render from exactly the same snapshot and
 * both honour a revoked or expired share link.
 */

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
}

export type PublicShareLookup =
    | { status: 'ok'; view: PublicShareView }
    | { status: 'not_found' }
    | { status: 'revoked' }
    | { status: 'expired' }

export function maskOwnerAddress(address: string): string {
    if (typeof address !== 'string') return ''
    return address.length > 10 ? `${address.slice(0, 4)}...${address.slice(-4)}` : address
}

/**
 * `expiresAt` is optional because shares are currently stored without an
 * expiry; one that carries it is enforced and reported.
 */
type PublicShareRecord = NonNullable<ReturnType<typeof databaseService.getPublicShareByHash>> & {
    expiresAt?: string | null
}

function getInactiveState(share: PublicShareRecord): 'revoked' | 'expired' | undefined {
    if (!share.active) return 'revoked'
    // Negated so that an unparseable expiry fails closed.
    if (share.expiresAt && !(Date.parse(share.expiresAt) > Date.now())) return 'expired'
    return undefined
}

export async function getPublicShareView(
    hash: string,
    surface: PublicShareSurface = 'view',
): Promise<PublicShareLookup> {
    const startedAt = performance.now()
    let grant: PublicShareRecord | undefined
    const report = (reasonCode: PublicShareReasonCode): void =>
        reportPublicShareOutcome({
            surface,
            reasonCode,
            durationMs: Math.round(performance.now() - startedAt),
            grant,
        })

    try {
        const share: PublicShareRecord | undefined = databaseService.getPublicShareByHash(hash)
        if (!share) {
            report('SHARE_NOT_FOUND')
            return { status: 'not_found' }
        }
        grant = share

        const inactive = getInactiveState(share)
        if (inactive) {
            report(inactive === 'revoked' ? 'SHARE_REVOKED' : 'SHARE_EXPIRED')
            return { status: inactive }
        }

        const portfolio = await portfolioStorage.getPortfolio(share.portfolioId)

        // The owner may revoke the share, or it may expire, while the portfolio
        // loads. Check again so a dead token never yields a snapshot.
        const current: PublicShareRecord | undefined = databaseService.getPublicShareByHash(hash)
        if (!current) {
            report('SHARE_NOT_FOUND')
            return { status: 'not_found' }
        }
        grant = current

        const inactiveNow = getInactiveState(current)
        if (inactiveNow) {
            report(inactiveNow === 'revoked' ? 'SHARE_REVOKED_DURING_READ' : 'SHARE_EXPIRED_DURING_READ')
            return { status: inactiveNow }
        }

        if (!portfolio) {
            report('SHARE_PORTFOLIO_MISSING')
            return { status: 'not_found' }
        }

        const view: PublicShareView = {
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
        }
        report('SHARE_RESOLVED')
        return { status: 'ok', view }
    } catch (error) {
        report('SHARE_LOOKUP_FAILED')
        throw error
    }
}
