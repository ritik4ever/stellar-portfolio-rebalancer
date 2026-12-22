/**
 * networkSwitchRecovery.ts — durable bookkeeping for wallet network switches.
 *
 * A programmatic wallet network switch can be interrupted: the user can reject
 * the wallet prompt, the wallet can answer long after the request (or never),
 * and the page can be reloaded while the prompt is still open. In all of those
 * cases the wallet may or may not have actually changed network.
 *
 * This module keeps one small record in sessionStorage so that:
 *  - a switch that was in flight when the page reloaded is re-checked against
 *    the wallet instead of being silently forgotten (or retried twice), and
 *  - every view that can execute trades (e.g. the rebalance review) reads the
 *    same persisted outcome the mismatch banner shows, so execution stays
 *    disabled while the wallet network does not match the network the quote
 *    was produced for, or while that cannot be confirmed.
 *
 * Nothing here talks to a wallet; callers pass in what they detected.
 */

import { networkLabel, type StellarNetwork } from './networkDetection'

export const NETWORK_SWITCH_STORAGE_KEY = 'spr:network-switch-recovery:v1'

/** Window event fired (same tab) whenever the persisted record changes. */
export const NETWORK_SWITCH_CHANGED_EVENT = 'spr:network-switch-recovery-changed'

function notifyChanged(): void {
    try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new Event(NETWORK_SWITCH_CHANGED_EVENT))
        }
    } catch {
        // ignore
    }
}

/** Records older than this are treated as abandoned and ignored. */
export const NETWORK_SWITCH_RECORD_TTL_MS = 30 * 60 * 1000

/** How long the banner waits for the wallet to answer a switch request. */
export const NETWORK_SWITCH_TIMEOUT_MS = 30_000

/**
 * - `pending`: a switch request was sent and no answer has been observed yet.
 * - `applied`: the wallet was re-detected on the target network.
 * - `rejected`: the wallet was re-detected on a different network after the
 *    request failed or completed (the switch did not take effect).
 * - `unconfirmed`: the wallet network could not be detected after the request,
 *    so whether the switch took effect is unknown.
 */
export type NetworkSwitchOutcome = 'pending' | 'applied' | 'rejected' | 'unconfirmed'

export interface NetworkSwitchRecord {
    /** Opaque id for this attempt; lets late answers be matched to the attempt that sent them. */
    attemptId: string
    walletType: string
    /** The network the app is configured for (and that quotes are produced on). */
    targetNetwork: StellarNetwork
    /** Wallet network observed before the switch was requested. */
    fromNetwork: StellarNetwork | null
    /** Wallet network observed most recently (null when detection failed). */
    observedNetwork: StellarNetwork | null
    outcome: NetworkSwitchOutcome
    startedAt: number
    updatedAt: number
    /** Short, non-sensitive reason for a non-applied outcome. */
    detail?: string
}

const OUTCOMES: readonly NetworkSwitchOutcome[] = ['pending', 'applied', 'rejected', 'unconfirmed']
const NETWORKS: readonly StellarNetwork[] = ['testnet', 'mainnet', 'standalone', 'futurenet', 'unknown']

function storage(): Storage | null {
    try {
        return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null
    } catch {
        return null
    }
}

function isNetwork(value: unknown): value is StellarNetwork {
    return typeof value === 'string' && (NETWORKS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is NetworkSwitchRecord {
    if (!value || typeof value !== 'object') return false
    const r = value as Record<string, unknown>
    return typeof r.attemptId === 'string'
        && typeof r.walletType === 'string'
        && isNetwork(r.targetNetwork)
        && (r.fromNetwork === null || isNetwork(r.fromNetwork))
        && (r.observedNetwork === null || isNetwork(r.observedNetwork))
        && typeof r.outcome === 'string' && (OUTCOMES as readonly string[]).includes(r.outcome)
        && typeof r.startedAt === 'number' && Number.isFinite(r.startedAt)
        && typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
}

export function createNetworkSwitchAttemptId(): string {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID()
        }
    } catch {
        // fall through
    }
    return `nsw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** Returns the persisted record, or null when there is none, it is corrupt, or it has expired. */
export function loadNetworkSwitchRecord(now: number = Date.now()): NetworkSwitchRecord | null {
    const store = storage()
    if (!store) return null
    let raw: string | null
    try {
        raw = store.getItem(NETWORK_SWITCH_STORAGE_KEY)
    } catch {
        return null
    }
    if (!raw) return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) {
            clearNetworkSwitchRecord()
            return null
        }
        if (now - parsed.updatedAt > NETWORK_SWITCH_RECORD_TTL_MS) {
            clearNetworkSwitchRecord()
            return null
        }
        return parsed
    } catch {
        clearNetworkSwitchRecord()
        return null
    }
}

export function saveNetworkSwitchRecord(record: NetworkSwitchRecord): void {
    const store = storage()
    if (!store) return
    try {
        store.setItem(NETWORK_SWITCH_STORAGE_KEY, JSON.stringify(record))
    } catch {
        // Storage full or blocked: the in-memory banner state still reflects the outcome.
        return
    }
    notifyChanged()
}

export function clearNetworkSwitchRecord(): void {
    const store = storage()
    if (!store) return
    let existed = false
    try {
        existed = store.getItem(NETWORK_SWITCH_STORAGE_KEY) !== null
        store.removeItem(NETWORK_SWITCH_STORAGE_KEY)
    } catch {
        return
    }
    if (existed) notifyChanged()
}

/**
 * Updates the persisted record only if it still belongs to `attemptId`.
 * A late answer from an older attempt therefore can never overwrite the
 * outcome of a newer one. Returns the stored record, or null when the
 * attempt is no longer current.
 */
export function updateNetworkSwitchRecord(
    attemptId: string,
    patch: Partial<Omit<NetworkSwitchRecord, 'attemptId'>>,
    now: number = Date.now(),
): NetworkSwitchRecord | null {
    const current = loadNetworkSwitchRecord(now)
    if (!current || current.attemptId !== attemptId) return null
    const next: NetworkSwitchRecord = { ...current, ...patch, attemptId, updatedAt: now }
    saveNetworkSwitchRecord(next)
    return next
}

/**
 * Folds a fresh wallet-network observation (e.g. from the periodic network
 * poll) into a settled record. When the wallet is now on the target network
 * the record is cleared, which re-enables execution; when it is on another
 * network a stale `unconfirmed` record becomes `rejected`. `pending` records
 * are left to the switch flow that owns them.
 */
export function reconcileNetworkSwitchRecord(
    configuredNetwork: StellarNetwork,
    detectedNetwork: StellarNetwork | null,
    now: number = Date.now(),
): NetworkSwitchRecord | null {
    const record = loadNetworkSwitchRecord(now)
    if (!record) return null
    if (record.targetNetwork !== configuredNetwork) {
        clearNetworkSwitchRecord()
        return null
    }
    if (record.outcome === 'pending' || detectedNetwork === null || detectedNetwork === 'unknown') return record
    if (detectedNetwork === record.targetNetwork) {
        clearNetworkSwitchRecord()
        return null
    }
    if (record.outcome === 'rejected' && record.observedNetwork === detectedNetwork) return record
    return updateNetworkSwitchRecord(record.attemptId, { outcome: 'rejected', observedNetwork: detectedNetwork }, now)
}

/**
 * Decides the outcome of a switch from what the wallet reports *after* the
 * request settled. The wallet is the source of truth: a rejected or timed-out
 * request can still have switched the network, and a "successful" request can
 * leave the wallet where it was.
 */
export function resolveNetworkSwitchOutcome(
    targetNetwork: StellarNetwork,
    detectedNetwork: StellarNetwork | null,
): Exclude<NetworkSwitchOutcome, 'pending'> {
    if (detectedNetwork === null || detectedNetwork === 'unknown') return 'unconfirmed'
    return detectedNetwork === targetNetwork ? 'applied' : 'rejected'
}

/**
 * Wallet network most recently reported by the periodic network check
 * (useNetworkDetection), independent of any switch attempt. Without it a wallet
 * that is simply on the wrong network, and never asked to switch, would leave
 * execution enabled for a quote bound to another network. Kept in memory: each
 * tab runs its own check.
 */
let observedWalletNetwork: StellarNetwork | null = null

export function getObservedWalletNetwork(): StellarNetwork | null {
    return observedWalletNetwork
}

/** Publish the wallet network seen by the network check (null when unknown or disconnected). */
export function setObservedWalletNetwork(network: StellarNetwork | null): void {
    const next = network === 'unknown' ? null : network
    if (next === observedWalletNetwork) return
    observedWalletNetwork = next
    notifyChanged()
}

export type ExecutionBlockReason =
    | 'wallet-network-mismatch'
    | 'network-switch-pending'
    | 'network-switch-unconfirmed'

export interface NetworkExecutionGuard {
    allowed: boolean
    reason: ExecutionBlockReason | null
    /** True when the block exists because the wallet network could not be confirmed. */
    uncertain: boolean
    /** Network the quote/plan is bound to. */
    quoteNetwork: StellarNetwork
    /** Last wallet network seen by the switch flow (null when unknown). */
    walletNetwork: StellarNetwork | null
    message: string | null
}

/**
 * Execution guard derived from the persisted switch record. With no record
 * (the normal case, or once a switch was applied) execution is allowed and
 * behaviour is unchanged. A record that targets a different network than the
 * quote is stale (configuration changed) and is ignored.
 */
export function getNetworkExecutionGuard(
    quoteNetwork: StellarNetwork,
    record: NetworkSwitchRecord | null = loadNetworkSwitchRecord(),
    observed: StellarNetwork | null = observedWalletNetwork,
): NetworkExecutionGuard {
    const base = { quoteNetwork, walletNetwork: record?.observedNetwork ?? observed }
    if (!record || record.targetNetwork !== quoteNetwork || record.outcome === 'applied') {
        // No switch attempt decides the outcome: fall back to what the network
        // check sees. A wallet known to be on another network blocks execution.
        if (observed && quoteNetwork !== 'unknown' && observed !== quoteNetwork) {
            return {
                quoteNetwork,
                walletNetwork: observed,
                allowed: false,
                reason: 'wallet-network-mismatch',
                uncertain: false,
                message: mismatchMessage(quoteNetwork, observed),
            }
        }
        return { ...base, allowed: true, reason: null, uncertain: false, message: null }
    }
    if (record.outcome === 'pending') {
        return {
            ...base,
            allowed: false,
            reason: 'network-switch-pending',
            uncertain: true,
            message: 'A wallet network switch is still awaiting a response. Execution is disabled until the wallet network is confirmed.',
        }
    }
    if (record.outcome === 'unconfirmed') {
        return {
            ...base,
            allowed: false,
            reason: 'network-switch-unconfirmed',
            uncertain: true,
            message: 'The wallet network could not be confirmed after a switch request. Execution is disabled until your wallet is confirmed on the quoted network.',
        }
    }
    return {
        ...base,
        allowed: false,
        reason: 'wallet-network-mismatch',
        uncertain: false,
        message: mismatchMessage(quoteNetwork, record.observedNetwork),
    }
}

function mismatchMessage(quoteNetwork: StellarNetwork, walletNetwork: StellarNetwork | null): string {
    const walletLabel = walletNetwork ? networkLabel(walletNetwork) : 'another network'
    const quoteLabel = networkLabel(quoteNetwork)
    return `This plan was quoted on ${quoteLabel}, but your wallet is on ${walletLabel}. Execution is disabled until the wallet is switched to ${quoteLabel}.`
}

/** Thrown by the execute mutation when the network guard blocks execution. */
export class NetworkExecutionBlockedError extends Error {
    readonly reason: ExecutionBlockReason | null
    constructor(guard: NetworkExecutionGuard) {
        super(guard.message ?? 'Execution is disabled until the wallet network is confirmed.')
        this.name = 'NetworkExecutionBlockedError'
        this.reason = guard.reason
    }
}

/** Throws when execution of a plan quoted on `quoteNetwork` is blocked. */
export function assertNetworkExecutionAllowed(quoteNetwork: StellarNetwork): void {
    const guard = getNetworkExecutionGuard(quoteNetwork)
    if (!guard.allowed) throw new NetworkExecutionBlockedError(guard)
}

/** Promise that rejects after `ms`, used to bound wallet switch requests. */
export function withNetworkSwitchTimeout<T>(promise: Promise<T>, ms: number = NETWORK_SWITCH_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new NetworkSwitchTimeoutError(ms)), ms)
        promise.then(
            (value) => { clearTimeout(timer); resolve(value) },
            (error) => { clearTimeout(timer); reject(error) },
        )
    })
}

export class NetworkSwitchTimeoutError extends Error {
    constructor(ms: number) {
        super(`The wallet did not respond to the network switch within ${Math.round(ms / 1000)} seconds.`)
        this.name = 'NetworkSwitchTimeoutError'
    }
}
