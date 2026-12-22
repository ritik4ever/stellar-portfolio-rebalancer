import { useEffect, useState } from 'react'
import { getConfiguredNetwork, type StellarNetwork } from '../utils/networkDetection'
import {
    NETWORK_SWITCH_CHANGED_EVENT,
    NETWORK_SWITCH_STORAGE_KEY,
    getNetworkExecutionGuard,
    type NetworkExecutionGuard,
} from '../utils/networkSwitchRecovery'

/**
 * Subscribes to the persisted network-switch record and returns whether trade
 * execution is allowed for a plan quoted on `quoteNetwork` (defaults to the
 * configured network, which is where the backend builds quotes).
 */
export function useNetworkExecutionGuard(quoteNetwork: StellarNetwork = getConfiguredNetwork()): NetworkExecutionGuard {
    const [guard, setGuard] = useState<NetworkExecutionGuard>(() => getNetworkExecutionGuard(quoteNetwork))

    useEffect(() => {
        const refresh = () => setGuard(getNetworkExecutionGuard(quoteNetwork))
        refresh()
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === NETWORK_SWITCH_STORAGE_KEY) refresh()
        }
        window.addEventListener(NETWORK_SWITCH_CHANGED_EVENT, refresh)
        window.addEventListener('storage', onStorage)
        return () => {
            window.removeEventListener(NETWORK_SWITCH_CHANGED_EVENT, refresh)
            window.removeEventListener('storage', onStorage)
        }
    }, [quoteNetwork])

    return guard
}
