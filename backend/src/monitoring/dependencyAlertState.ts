import { logger } from '../utils/logger.js'
import type { PublicCheckStatus } from './publicStatus.js'

export type DependencyAlertAction = 'opened' | 'resolved' | 'ignored_stale' | 'unchanged'

export interface ProbeToken {
    dependency: string
    epoch: number
    sequence: number
    startedAtMs: number
}

export interface DependencyAlertEvent {
    id: string
    dependency: string
    action: 'opened' | 'resolved'
    fromStatus: PublicCheckStatus
    toStatus: PublicCheckStatus
    reason: string
    epoch: number
    sequence: number
    timestamp: string
}

export interface DependencyRecord {
    dependency: string
    status: PublicCheckStatus
    alertActive: boolean
    activeAlertId: string | null
    lastAppliedEpoch: number
    lastAppliedSequence: number
    lastReason: string
    lastUpdatedAt: string | null
    consecutiveFailures: number
}

export interface DependencyAlertStateSnapshot {
    epoch: number
    nextSequence: number
    dependencies: Record<string, DependencyRecord>
    committedEventIds: string[]
}

export interface DependencyAlertStateStore {
    load(): DependencyAlertStateSnapshot | null
    save(snapshot: DependencyAlertStateSnapshot): void
}

export interface ApplyProbeResultOutcome {
    applied: boolean
    action: DependencyAlertAction
    record: DependencyRecord
    event?: DependencyAlertEvent
}

export interface DependencyMonitorAlertStateOptions {
    /** Number of consecutive non-ok probes required before opening an alert. Defaults to 1. */
    failureThreshold?: number
    /** Optional persistence adapter so committed alert state survives restarts. */
    store?: DependencyAlertStateStore
    /** Optional clock function for deterministic testing. */
    now?: () => number
    /** Optional callback invoked once per committed alert transition (opened/resolved). */
    onAlertTransition?: (event: DependencyAlertEvent) => void
}

/**
 * Tracks dependency probe health and alert state with monotonic epoch/sequence
 * guards so delayed or pre-restart probe results arriving after recovery cannot
 * regress state or emit duplicate alerts, and committed transitions are neither
 * dropped nor duplicated across restarts.
 */
export class DependencyMonitorAlertState {
    private epoch: number
    private nextSequence: number
    private readonly failureThreshold: number
    private readonly store?: DependencyAlertStateStore
    private readonly now: () => number
    private readonly onAlertTransition?: (event: DependencyAlertEvent) => void
    private readonly dependencies = new Map<string, DependencyRecord>()
    private readonly committedEventIds = new Set<string>()

    constructor(options: DependencyMonitorAlertStateOptions = {}) {
        const threshold = options.failureThreshold ?? 1
        this.failureThreshold = Number.isInteger(threshold) && threshold >= 1 ? threshold : 1
        this.store = options.store
        this.now = options.now ?? Date.now
        this.onAlertTransition = options.onAlertTransition

        const restored = this.store?.load() ?? null
        if (restored) {
            // Advance the epoch on restart so any in-flight probes from the
            // previous process/run are rejected as stale when they arrive late.
            this.epoch = restored.epoch + 1
            this.nextSequence = Math.max(1, restored.nextSequence)
            for (const [key, record] of Object.entries(restored.dependencies)) {
                this.dependencies.set(key, { ...record })
            }
            for (const id of restored.committedEventIds) {
                this.committedEventIds.add(id)
            }
            this.persist()
        } else {
            this.epoch = 1
            this.nextSequence = 1
        }
    }

    /** Current monotonic restart epoch. */
    getEpoch(): number {
        return this.epoch
    }

    /**
     * Issue a probe token before starting an async dependency probe.
     * Pass this token back to `applyProbeResult` when the probe resolves.
     */
    beginProbe(dependency: string): ProbeToken {
        const sequence = this.nextSequence++
        return {
            dependency,
            epoch: this.epoch,
            sequence,
            startedAtMs: this.now(),
        }
    }

    /**
     * Simulate or perform a monitor restart in-process: advances the epoch so
     * any still-in-flight probes from before the restart are ignored on arrival,
     * while preserving committed alert state.
     */
    restart(): number {
        this.epoch += 1
        this.persist()
        return this.epoch
    }

    /** Read the current state for a single dependency. */
    getRecord(dependency: string): DependencyRecord {
        const existing = this.dependencies.get(dependency)
        if (existing) return { ...existing }
        return {
            dependency,
            status: 'ok',
            alertActive: false,
            activeAlertId: null,
            lastAppliedEpoch: 0,
            lastAppliedSequence: 0,
            lastReason: 'ok',
            lastUpdatedAt: null,
            consecutiveFailures: 0,
        }
    }

    /** Return a serializable snapshot of the current alert state. */
    getSnapshot(): DependencyAlertStateSnapshot {
        const deps: Record<string, DependencyRecord> = {}
        for (const [key, value] of this.dependencies.entries()) {
            deps[key] = { ...value }
        }
        return {
            epoch: this.epoch,
            nextSequence: this.nextSequence,
            dependencies: deps,
            committedEventIds: Array.from(this.committedEventIds),
        }
    }

    /**
     * Apply a completed probe result guarded by its `(epoch, sequence)` token.
     *
     * Stale results (from an earlier restart epoch, or from an older sequence
     * than the last applied result for the same dependency) are ignored so a
     * delayed failure arriving after recovery cannot clobber healthy state or
     * fire a duplicate/phantom alert.
     */
    applyProbeResult(
        token: ProbeToken,
        status: PublicCheckStatus,
        reason: string,
    ): ApplyProbeResultOutcome {
        const current = this.getRecord(token.dependency)

        // Reject probes started before a restart or overtaken by a newer probe.
        const isStaleEpoch = token.epoch < this.epoch
        const isStaleSequence =
            token.epoch < current.lastAppliedEpoch ||
            (token.epoch === current.lastAppliedEpoch && token.sequence <= current.lastAppliedSequence)

        if (isStaleEpoch || isStaleSequence) {
            logger.debug('[MONITORING] Ignoring stale dependency probe result', {
                dependency: token.dependency,
                tokenEpoch: token.epoch,
                currentEpoch: this.epoch,
                tokenSequence: token.sequence,
                lastAppliedSequence: current.lastAppliedSequence,
                status,
            })
            return {
                applied: false,
                action: 'ignored_stale',
                record: current,
            }
        }

        const timestamp = new Date(this.now()).toISOString()
        const previousStatus = current.status
        const isHealthy = status === 'ok'
        const consecutiveFailures = isHealthy ? 0 : current.consecutiveFailures + 1

        let alertActive = current.alertActive
        let activeAlertId = current.activeAlertId
        let action: DependencyAlertAction = 'unchanged'
        let event: DependencyAlertEvent | undefined

        if (!isHealthy && !alertActive && consecutiveFailures >= this.failureThreshold) {
            const eventId = `${token.dependency}:opened:${token.epoch}:${token.sequence}`
            alertActive = true
            activeAlertId = eventId
            if (!this.committedEventIds.has(eventId)) {
                this.committedEventIds.add(eventId)
                action = 'opened'
                event = {
                    id: eventId,
                    dependency: token.dependency,
                    action: 'opened',
                    fromStatus: previousStatus,
                    toStatus: status,
                    reason,
                    epoch: token.epoch,
                    sequence: token.sequence,
                    timestamp,
                }
            }
        } else if (isHealthy && alertActive) {
            const eventId = `${token.dependency}:resolved:${activeAlertId ?? `${token.epoch}:${token.sequence}`}`
            alertActive = false
            activeAlertId = null
            if (!this.committedEventIds.has(eventId)) {
                this.committedEventIds.add(eventId)
                action = 'resolved'
                event = {
                    id: eventId,
                    dependency: token.dependency,
                    action: 'resolved',
                    fromStatus: previousStatus,
                    toStatus: status,
                    reason,
                    epoch: token.epoch,
                    sequence: token.sequence,
                    timestamp,
                }
            }
        }

        const updated: DependencyRecord = {
            dependency: token.dependency,
            status,
            alertActive,
            activeAlertId,
            lastAppliedEpoch: token.epoch,
            lastAppliedSequence: token.sequence,
            lastReason: reason,
            lastUpdatedAt: timestamp,
            consecutiveFailures,
        }

        this.dependencies.set(token.dependency, updated)
        this.persist()

        if (event && this.onAlertTransition) {
            this.onAlertTransition(event)
        }

        return {
            applied: true,
            action,
            record: { ...updated },
            event,
        }
    }

    private persist(): void {
        if (!this.store) return
        this.store.save(this.getSnapshot())
    }
}
