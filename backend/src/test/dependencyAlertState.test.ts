import { describe, it, expect, vi } from 'vitest'
import {
    DependencyMonitorAlertState,
    type DependencyAlertEvent,
    type DependencyAlertStateSnapshot,
    type DependencyAlertStateStore,
} from '../monitoring/dependencyAlertState.js'

function createMemoryStore(): DependencyAlertStateStore & { snapshot: DependencyAlertStateSnapshot | null } {
    const store = {
        snapshot: null as DependencyAlertStateSnapshot | null,
        load(): DependencyAlertStateSnapshot | null {
            return store.snapshot ? structuredClone(store.snapshot) : null
        },
        save(snapshot: DependencyAlertStateSnapshot): void {
            store.snapshot = structuredClone(snapshot)
        },
    }
    return store
}

describe('DependencyMonitorAlertState', () => {
    it('ignores a delayed failed probe arriving after recovery', () => {
        const events: DependencyAlertEvent[] = []
        let clock = 1_000_000
        const monitor = new DependencyMonitorAlertState({
            now: () => clock,
            onAlertTransition: (event) => events.push(event),
        })

        // Initial failure opens an alert once.
        const initialFail = monitor.beginProbe('stellar_dex')
        const opened = monitor.applyProbeResult(initialFail, 'down', 'timeout')
        expect(opened.applied).toBe(true)
        expect(opened.action).toBe('opened')
        expect(opened.record.alertActive).toBe(true)

        // Probe #2 starts while still failing, but its response is delayed.
        clock += 1_000
        const delayedFail = monitor.beginProbe('stellar_dex')

        // Probe #3 starts after recovery and resolves first.
        clock += 1_000
        const recoveryProbe = monitor.beginProbe('stellar_dex')
        const resolved = monitor.applyProbeResult(recoveryProbe, 'ok', 'ok')
        expect(resolved.applied).toBe(true)
        expect(resolved.action).toBe('resolved')
        expect(resolved.record.status).toBe('ok')
        expect(resolved.record.alertActive).toBe(false)

        // Delayed Probe #2 now arrives with a failure after recovery.
        clock += 1_000
        const staleOutcome = monitor.applyProbeResult(delayedFail, 'down', 'timeout')
        expect(staleOutcome.applied).toBe(false)
        expect(staleOutcome.action).toBe('ignored_stale')
        expect(staleOutcome.event).toBeUndefined()

        // State remains healthy and no duplicate alert was emitted.
        const record = monitor.getRecord('stellar_dex')
        expect(record.status).toBe('ok')
        expect(record.alertActive).toBe(false)
        expect(events.map((e) => e.action)).toEqual(['opened', 'resolved'])
    })

    it('ignores a pre-restart probe result arriving after restart and recovery', () => {
        const events: DependencyAlertEvent[] = []
        const store = createMemoryStore()
        let clock = 2_000_000

        const beforeRestart = new DependencyMonitorAlertState({
            store,
            now: () => clock,
            onAlertTransition: (event) => events.push(event),
        })

        // Open an alert and start an in-flight probe before restart.
        const openToken = beforeRestart.beginProbe('reflector_oracle')
        beforeRestart.applyProbeResult(openToken, 'degraded', 'unreachable')
        const preRestartInFlight = beforeRestart.beginProbe('reflector_oracle')
        expect(events).toHaveLength(1)
        expect(events[0].action).toBe('opened')

        // Simulate process restart restoring committed state from store.
        clock += 5_000
        const afterRestart = new DependencyMonitorAlertState({
            store,
            now: () => clock,
            onAlertTransition: (event) => events.push(event),
        })
        expect(afterRestart.getEpoch()).toBe(beforeRestart.getEpoch() + 1)

        // Committed active alert was not dropped across restart.
        expect(afterRestart.getRecord('reflector_oracle').alertActive).toBe(true)

        // Repeated failure after restart does not duplicate the open alert.
        const postRestartFail = afterRestart.beginProbe('reflector_oracle')
        const stillDown = afterRestart.applyProbeResult(postRestartFail, 'degraded', 'unreachable')
        expect(stillDown.applied).toBe(true)
        expect(stillDown.action).toBe('unchanged')
        expect(events).toHaveLength(1)

        // Recovery after restart resolves the alert once.
        clock += 1_000
        const postRestartOk = afterRestart.beginProbe('reflector_oracle')
        const recovered = afterRestart.applyProbeResult(postRestartOk, 'ok', 'ok')
        expect(recovered.applied).toBe(true)
        expect(recovered.action).toBe('resolved')
        expect(events.map((e) => e.action)).toEqual(['opened', 'resolved'])

        // Late pre-restart probe result arrives and is ignored.
        const lateOutcome = afterRestart.applyProbeResult(preRestartInFlight, 'degraded', 'timeout')
        expect(lateOutcome.applied).toBe(false)
        expect(lateOutcome.action).toBe('ignored_stale')
        expect(afterRestart.getRecord('reflector_oracle').status).toBe('ok')
        expect(afterRestart.getRecord('reflector_oracle').alertActive).toBe(false)
        expect(events.map((e) => e.action)).toEqual(['opened', 'resolved'])
    })

    it('neither drops nor duplicates alerts across repeated probes and in-process restarts', () => {
        const onAlertTransition = vi.fn()
        const monitor = new DependencyMonitorAlertState({
            failureThreshold: 2,
            onAlertTransition,
        })

        // First failure below threshold does not open an alert.
        const p1 = monitor.beginProbe('stellar_dex')
        expect(monitor.applyProbeResult(p1, 'down', 'timeout').action).toBe('unchanged')
        expect(monitor.getRecord('stellar_dex').alertActive).toBe(false)

        // Second consecutive failure opens the alert once.
        const p2 = monitor.beginProbe('stellar_dex')
        expect(monitor.applyProbeResult(p2, 'down', 'timeout').action).toBe('opened')
        expect(monitor.getRecord('stellar_dex').alertActive).toBe(true)

        // Third consecutive failure does not duplicate the open alert.
        const p3 = monitor.beginProbe('stellar_dex')
        expect(monitor.applyProbeResult(p3, 'down', 'timeout').action).toBe('unchanged')

        // In-process restart preserves active alert and invalidates pre-restart tokens.
        const staleBeforeRestart = monitor.beginProbe('stellar_dex')
        monitor.restart()
        expect(monitor.getRecord('stellar_dex').alertActive).toBe(true)
        expect(monitor.applyProbeResult(staleBeforeRestart, 'ok', 'ok').action).toBe('ignored_stale')
        expect(monitor.getRecord('stellar_dex').alertActive).toBe(true)

        // Post-restart healthy probe resolves the alert once.
        const p4 = monitor.beginProbe('stellar_dex')
        expect(monitor.applyProbeResult(p4, 'ok', 'ok').action).toBe('resolved')

        // Subsequent healthy probe does not emit a duplicate resolve.
        const p5 = monitor.beginProbe('stellar_dex')
        expect(monitor.applyProbeResult(p5, 'ok', 'ok').action).toBe('unchanged')

        expect(onAlertTransition).toHaveBeenCalledTimes(2)
        expect(onAlertTransition.mock.calls[0][0].action).toBe('opened')
        expect(onAlertTransition.mock.calls[1][0].action).toBe('resolved')
    })
})
