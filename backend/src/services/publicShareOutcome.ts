/**
 * Operator-facing outcomes for public portfolio share tokens (SPR-2026-374).
 *
 * The share hash in the URL is a bearer credential, so it never appears here,
 * not even as a digest: it is only 32 bits long, and an unsalted digest of it
 * could be reversed by brute force. Outcomes are tied to a request through its
 * redacted correlation ID instead.
 */
import { createHash } from 'node:crypto'

import { bucketPortfolioId, recordPublicShareOutcomeMetric } from '../observability/metrics.js'
import { logger } from '../utils/logger.js'
import { getRequestContext, runWithRequestContext } from '../utils/requestContext.js'

/** The only access an owner can approve today: a masked, read-only snapshot. */
export const PUBLIC_SHARE_SCOPE = 'read_only'

export type PublicShareSurface = 'view' | 'og_image'

export type PublicShareOutcome = 'success' | 'rejected' | 'expired' | 'error'

const OUTCOME_BY_REASON = {
    SHARE_RESOLVED: 'success',
    SHARE_NOT_FOUND: 'rejected',
    SHARE_PORTFOLIO_MISSING: 'rejected',
    SHARE_REVOKED: 'rejected',
    SHARE_REVOKED_DURING_READ: 'rejected',
    SHARE_EXPIRED: 'expired',
    SHARE_EXPIRED_DURING_READ: 'expired',
    SHARE_LOOKUP_FAILED: 'error',
} as const satisfies Record<string, PublicShareOutcome>

export type PublicShareReasonCode = keyof typeof OUTCOME_BY_REASON

/** Non-secret facts about the grant. The owner address is deliberately absent. */
export interface PublicShareGrant {
    portfolioId: string
    createdAt: string
    revokedAt?: string | null
    expiresAt?: string | null
}

const UUID_REGEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * `X-Correlation-Id` and `X-Request-Id` are caller-controlled and may carry
 * anything. UUIDs (the format the backend generates) pass through so they still
 * join to the request logs; any other value is replaced by a short digest.
 */
export function redactCorrelationId(id: string | undefined): string | undefined {
    if (!id) return undefined
    if (UUID_REGEX.test(id)) return id
    return `redacted:${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

/** Log and count one share lookup. Never throws: telemetry must not fail a read. */
export function reportPublicShareOutcome(input: {
    surface: PublicShareSurface
    reasonCode: PublicShareReasonCode
    durationMs: number
    grant?: PublicShareGrant
}): void {
    const { surface, reasonCode, durationMs, grant } = input
    const outcome = OUTCOME_BY_REASON[reasonCode]

    recordPublicShareOutcomeMetric({ surface, outcome, reasonCode })

    try {
        const fields = {
            event: 'public_share_outcome',
            surface,
            outcome,
            reasonCode,
            durationMs,
            ...(grant && {
                scope: PUBLIC_SHARE_SCOPE,
                portfolioBucket: bucketPortfolioId(grant.portfolioId),
                approvedAt: grant.createdAt,
                revokedAt: grant.revokedAt ?? null,
                expiresAt: grant.expiresAt ?? null,
            }),
        }

        // The logger adds the context IDs to every line, so swap in redacted
        // ones for this line rather than logging them next to the raw values.
        const context = getRequestContext()
        runWithRequestContext(
            {
                ...context,
                requestId: redactCorrelationId(context?.requestId),
                correlationId: redactCorrelationId(context?.correlationId),
            },
            () => {
                const log = outcome === 'error' ? logger.error : logger.info
                log.call(logger, 'Public share outcome', fields)
            },
        )
    } catch (error) {
        console.error('[PUBLIC_SHARE] Failed to log share outcome:', error)
    }
}
