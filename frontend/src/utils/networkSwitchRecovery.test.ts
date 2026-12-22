import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    NETWORK_SWITCH_CHANGED_EVENT,
    NETWORK_SWITCH_RECORD_TTL_MS,
    NETWORK_SWITCH_STORAGE_KEY,
    NetworkExecutionBlockedError,
    NetworkSwitchTimeoutError,
    assertNetworkExecutionAllowed,
    clearNetworkSwitchRecord,
    getNetworkExecutionGuard,
    getObservedWalletNetwork,
    loadNetworkSwitchRecord,
    reconcileNetworkSwitchRecord,
    resolveNetworkSwitchOutcome,
    saveNetworkSwitchRecord,
    setObservedWalletNetwork,
    updateNetworkSwitchRecord,
    withNetworkSwitchTimeout,
    type NetworkSwitchRecord,
} from './networkSwitchRecovery'

const NOW = 1_800_000_000_000

function record(overrides: Partial<NetworkSwitchRecord> = {}): NetworkSwitchRecord {
    return {
        attemptId: 'attempt-1',
        walletType: 'hana',
        targetNetwork: 'mainnet',
        fromNetwork: 'testnet',
        observedNetwork: 'testnet',
        outcome: 'pending',
        startedAt: NOW,
        updatedAt: NOW,
        ...overrides,
    }
}

beforeEach(() => sessionStorage.clear())
afterEach(() => {
    sessionStorage.clear()
    vi.useRealTimers()
})

describe('resolveNetworkSwitchOutcome', () => {
    it('treats the re-detected wallet network as the source of truth', () => {
        expect(resolveNetworkSwitchOutcome('mainnet', 'mainnet')).toBe('applied')
        expect(resolveNetworkSwitchOutcome('mainnet', 'testnet')).toBe('rejected')
        expect(resolveNetworkSwitchOutcome('mainnet', null)).toBe('unconfirmed')
        expect(resolveNetworkSwitchOutcome('mainnet', 'unknown')).toBe('unconfirmed')
    })
})

describe('persisted switch record', () => {
    it('round-trips, expires, and discards corrupt data', () => {
        saveNetworkSwitchRecord(record())
        expect(loadNetworkSwitchRecord(NOW)?.attemptId).toBe('attempt-1')
        expect(loadNetworkSwitchRecord(NOW + NETWORK_SWITCH_RECORD_TTL_MS + 1)).toBeNull()
        expect(sessionStorage.getItem(NETWORK_SWITCH_STORAGE_KEY)).toBeNull()

        sessionStorage.setItem(NETWORK_SWITCH_STORAGE_KEY, '{"attemptId":1}')
        expect(loadNetworkSwitchRecord(NOW)).toBeNull()
        sessionStorage.setItem(NETWORK_SWITCH_STORAGE_KEY, 'not json')
        expect(loadNetworkSwitchRecord(NOW)).toBeNull()
    })

    it('never lets a late answer from an older attempt overwrite a newer one', () => {
        saveNetworkSwitchRecord(record({ attemptId: 'newer' }))
        expect(updateNetworkSwitchRecord('older', { outcome: 'applied' }, NOW)).toBeNull()
        expect(loadNetworkSwitchRecord(NOW)?.outcome).toBe('pending')
        expect(updateNetworkSwitchRecord('newer', { outcome: 'rejected' }, NOW + 1)?.outcome).toBe('rejected')
    })

    it('notifies same-tab listeners on save and clear', () => {
        const listener = vi.fn()
        window.addEventListener(NETWORK_SWITCH_CHANGED_EVENT, listener)
        saveNetworkSwitchRecord(record())
        clearNetworkSwitchRecord()
        clearNetworkSwitchRecord() // nothing stored: no event
        window.removeEventListener(NETWORK_SWITCH_CHANGED_EVENT, listener)
        expect(listener).toHaveBeenCalledTimes(2)
    })
})

describe('getNetworkExecutionGuard', () => {
    it('allows execution when there is no record (unchanged default behaviour)', () => {
        expect(getNetworkExecutionGuard('mainnet', null)).toMatchObject({ allowed: true, reason: null })
    })

    it('disables execution for a mainnet quote when the switch away from testnet was rejected', () => {
        const guard = getNetworkExecutionGuard('mainnet', record({ outcome: 'rejected', observedNetwork: 'testnet' }))
        expect(guard).toMatchObject({ allowed: false, reason: 'wallet-network-mismatch', uncertain: false, walletNetwork: 'testnet' })
        expect(guard.message).toMatch(/quoted on Mainnet \(Public\).*wallet is on Testnet/)
    })

    it('reports uncertainty explicitly while pending or unconfirmed', () => {
        expect(getNetworkExecutionGuard('mainnet', record({ outcome: 'pending' }))).toMatchObject({
            allowed: false, reason: 'network-switch-pending', uncertain: true,
        })
        expect(getNetworkExecutionGuard('mainnet', record({ outcome: 'unconfirmed', observedNetwork: null }))).toMatchObject({
            allowed: false, reason: 'network-switch-unconfirmed', uncertain: true,
        })
    })

    it('ignores applied records and records for a different quote network', () => {
        expect(getNetworkExecutionGuard('mainnet', record({ outcome: 'applied' })).allowed).toBe(true)
        expect(getNetworkExecutionGuard('testnet', record({ outcome: 'rejected' })).allowed).toBe(true)
    })
})

describe('reconcileNetworkSwitchRecord', () => {
    it('clears the record once the wallet reports the target network', () => {
        saveNetworkSwitchRecord(record({ outcome: 'rejected' }))
        expect(reconcileNetworkSwitchRecord('mainnet', 'mainnet', NOW)).toBeNull()
        expect(loadNetworkSwitchRecord(NOW)).toBeNull()
    })

    it('turns an unconfirmed outcome into rejected when the wallet is seen elsewhere', () => {
        saveNetworkSwitchRecord(record({ outcome: 'unconfirmed', observedNetwork: null }))
        expect(reconcileNetworkSwitchRecord('mainnet', 'testnet', NOW)?.outcome).toBe('rejected')
    })

    it('leaves pending records to the switch flow and keeps state when detection fails', () => {
        saveNetworkSwitchRecord(record({ outcome: 'pending' }))
        expect(reconcileNetworkSwitchRecord('mainnet', 'testnet', NOW)?.outcome).toBe('pending')
        saveNetworkSwitchRecord(record({ outcome: 'unconfirmed' }))
        expect(reconcileNetworkSwitchRecord('mainnet', null, NOW)?.outcome).toBe('unconfirmed')
    })

    it('drops records made for a different configured network', () => {
        saveNetworkSwitchRecord(record({ targetNetwork: 'testnet', outcome: 'rejected' }))
        expect(reconcileNetworkSwitchRecord('mainnet', 'testnet', NOW)).toBeNull()
        expect(loadNetworkSwitchRecord(NOW)).toBeNull()
    })
})

describe('withNetworkSwitchTimeout', () => {
    it('rejects when the wallet never answers', async () => {
        vi.useFakeTimers()
        const pending = withNetworkSwitchTimeout(new Promise(() => {}), 1000)
        const assertion = expect(pending).rejects.toBeInstanceOf(NetworkSwitchTimeoutError)
        await vi.advanceTimersByTimeAsync(1000)
        await assertion
    })

    it('passes through answers that arrive in time', async () => {
        await expect(withNetworkSwitchTimeout(Promise.resolve('ok'), 1000)).resolves.toBe('ok')
        await expect(withNetworkSwitchTimeout(Promise.reject(new Error('User rejected')), 1000)).rejects.toThrow('User rejected')
    })
})

describe('observed wallet network (no switch attempt)', () => {
    afterEach(() => setObservedWalletNetwork(null))

    it('blocks a mainnet quote while the network check sees a testnet wallet', () => {
        setObservedWalletNetwork('testnet')
        expect(getNetworkExecutionGuard('mainnet', null)).toMatchObject({
            allowed: false,
            reason: 'wallet-network-mismatch',
            uncertain: false,
            walletNetwork: 'testnet',
            quoteNetwork: 'mainnet',
        })
        expect(getNetworkExecutionGuard('mainnet', null).message).toMatch(/quoted on Mainnet \(Public\), but your wallet is on Testnet/)
    })

    it('allows execution when the wallet matches the quote or its network is unknown', () => {
        setObservedWalletNetwork('mainnet')
        expect(getNetworkExecutionGuard('mainnet', null).allowed).toBe(true)
        setObservedWalletNetwork('unknown')
        expect(getObservedWalletNetwork()).toBeNull()
        expect(getNetworkExecutionGuard('mainnet', null).allowed).toBe(true)
        setObservedWalletNetwork(null)
        expect(getNetworkExecutionGuard('mainnet', null).allowed).toBe(true)
    })

    it('lets a pending switch attempt keep its own, more specific reason', () => {
        setObservedWalletNetwork('testnet')
        expect(getNetworkExecutionGuard('mainnet', record({ outcome: 'pending' })).reason).toBe('network-switch-pending')
    })

    it('still blocks after an applied switch if the wallet moved away again', () => {
        setObservedWalletNetwork('testnet')
        expect(getNetworkExecutionGuard('mainnet', record({ outcome: 'applied' })).reason).toBe('wallet-network-mismatch')
    })

    it('notifies subscribers only when the observed network changes', () => {
        const listener = vi.fn()
        window.addEventListener(NETWORK_SWITCH_CHANGED_EVENT, listener)
        setObservedWalletNetwork('testnet')
        setObservedWalletNetwork('testnet')
        setObservedWalletNetwork('mainnet')
        window.removeEventListener(NETWORK_SWITCH_CHANGED_EVENT, listener)
        expect(listener).toHaveBeenCalledTimes(2)
    })

    it('assertNetworkExecutionAllowed throws a typed error while blocked', () => {
        setObservedWalletNetwork('testnet')
        expect(() => assertNetworkExecutionAllowed('mainnet')).toThrow(NetworkExecutionBlockedError)
        setObservedWalletNetwork('mainnet')
        expect(() => assertNetworkExecutionAllowed('mainnet')).not.toThrow()
    })
})
