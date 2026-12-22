/**
 * networkSwitchTelemetry.ts — redacted reference and telemetry for wallet
 * network switch outcomes (see networkSwitchRecovery.ts for the outcomes).
 *
 * Each switch attempt already has an opaque attempt id. Users see, and
 * telemetry carries, only a short redacted form of it (`nsw-1a2b…9f0e`), so a
 * support request can be matched to the operator-side event without exposing
 * anything about the wallet. The payload is a fixed whitelist: no wallet
 * address, public key or raw wallet error text is ever sent.
 *
 * Phase, for telling a pending switch from a committed one:
 *  - `pending`: request sent, no answer observed yet;
 *  - `committed`: the wallet was re-detected on the target network (`applied`);
 *  - `not_committed`: `rejected` or `unconfirmed`; execution stays disabled.
 */

import { trackEvent } from '../analytics'
import { Sentry } from '../observability'
import { WalletError } from './walletAdapters'
import type { StellarNetwork } from './networkDetection'
import type { NetworkSwitchOutcome } from './networkSwitchRecovery'

export const NETWORK_SWITCH_EVENT = 'wallet_network_switch'

export type NetworkSwitchPhase = 'pending' | 'committed' | 'not_committed'

/** Short reasons only; never free text from the wallet. */
export type NetworkSwitchReason = 'user-rejected' | 'request-failed' | 'network-unchanged' | 'network-unreadable'

export function networkSwitchPhase(outcome: NetworkSwitchOutcome): NetworkSwitchPhase {
    if (outcome === 'pending') return 'pending'
    return outcome === 'applied' ? 'committed' : 'not_committed'
}

/** Short, non-identifying form of an attempt id, safe to show and to log. */
export function redactNetworkSwitchReference(attemptId: string | null | undefined): string {
    if (!attemptId) return 'unavailable'
    const body = attemptId.startsWith('nsw-') ? attemptId.slice('nsw-'.length) : attemptId
    const compact = body.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
    if (compact.length <= 8) return `nsw-${compact}`
    return `nsw-${compact.slice(0, 4)}…${compact.slice(-4)}`
}

/** True when a switch request failed because the user declined it in the wallet. */
export function isUserRejection(error: unknown): boolean {
    if (error instanceof WalletError && error.code === 'USER_DECLINED') return true
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /\b(user|request)\b.*\b(declin|reject|cancel|denied)/i.test(message)
        || /\b(rejected|declined|denied) by (the )?user\b/i.test(message)
}

export interface NetworkSwitchReport {
    attemptId: string
    outcome: NetworkSwitchOutcome
    targetNetwork: StellarNetwork
    fromNetwork: StellarNetwork | null
    observedNetwork: StellarNetwork | null
    walletType?: string
    reason?: NetworkSwitchReason
    /** The outcome was found by re-checking a switch interrupted by a reload. */
    recovered?: boolean
}

/** The exact payload sent to analytics and Sentry. */
export function toNetworkSwitchPayload(report: NetworkSwitchReport): Record<string, string> {
    const payload: Record<string, string> = {
        ref: redactNetworkSwitchReference(report.attemptId),
        outcome: report.outcome,
        phase: networkSwitchPhase(report.outcome),
        to: report.targetNetwork,
        from: report.fromNetwork ?? 'unknown',
        observed: report.observedNetwork ?? 'unknown',
    }
    if (report.walletType) payload.walletType = report.walletType
    if (report.reason) payload.reason = report.reason
    if (report.recovered) payload.recovered = 'true'
    return payload
}

/** Emit one outcome to the existing analytics and error-reporting layers. */
export function reportNetworkSwitch(report: NetworkSwitchReport): Record<string, string> {
    const payload = toNetworkSwitchPayload(report)
    try {
        trackEvent(NETWORK_SWITCH_EVENT, payload)
    } catch { /* reporting must never break the switch flow */ }
    try {
        Sentry.addBreadcrumb({
            category: 'wallet.network',
            message: `network switch ${payload.phase} (${payload.outcome})`,
            level: payload.phase === 'not_committed' ? 'warning' : 'info',
            data: payload,
        })
    } catch { /* ignore */ }
    return payload
}
