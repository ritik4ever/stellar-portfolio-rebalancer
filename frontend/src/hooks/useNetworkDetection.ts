import { useState, useEffect, useCallback, useRef } from 'react'
import { walletManager } from '../utils/walletManager'
import {
  StellarNetwork,
  NetworkDetectionResult,
  getConfiguredNetwork,
  detectWalletNetwork,
} from '../utils/networkDetection'
import { reconcileNetworkSwitchRecord, setObservedWalletNetwork } from '../utils/networkSwitchRecovery'

export function useNetworkDetection(): NetworkDetectionResult & {
  recheck: () => void
  confirmNetworkSwitch: () => void
  cancelNetworkSwitch: () => void
} {
  const [configuredNetwork] = useState<StellarNetwork>(getConfiguredNetwork)
  const [walletNetwork, setWalletNetwork] = useState<StellarNetwork | null>(null)
  const [pendingWalletNetwork, setPendingWalletNetwork] = useState<StellarNetwork | null>(null)
  // A ref, not state: the polling callback is created once, so state would be
  // read stale and a cancelled switch would be prompted again on the next poll.
  const ignoredWalletNetworkRef = useRef<StellarNetwork | null>(null)
  const [checking, setChecking] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const checkNetwork = useCallback(async () => {
    setChecking(true)
    setError(null)
    try {
      const walletType = walletManager.getWalletType() ?? undefined
      if (!walletType) {
        setObservedWalletNetwork(null)
        return
      }
      const detected = await detectWalletNetwork(walletType)
      // Keep any persisted network-switch outcome in step with what the
      // wallet reports now (clears it once the wallet is on the right network).
      reconcileNetworkSwitchRecord(configuredNetwork, detected)
      // Every execution guard also sees a plain wrong-network wallet, not only
      // the outcome of a switch attempt.
      setObservedWalletNetwork(detected)
      
      setWalletNetwork((prev) => {
        if (prev === null) {
          return detected
        }
        if (detected !== prev && detected !== ignoredWalletNetworkRef.current) {
          setPendingWalletNetwork(detected)
          return prev
        }
        return prev
      })
    } catch (err) {
      setObservedWalletNetwork(null)
      setWalletNetwork(null)
      setError(err instanceof Error ? err.message : 'Failed to detect wallet network')
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    checkNetwork()
    const intervalId = setInterval(checkNetwork, 3000)
    return () => clearInterval(intervalId)
  }, [checkNetwork])

  const confirmNetworkSwitch = useCallback(() => {
    if (pendingWalletNetwork) {
      setWalletNetwork(pendingWalletNetwork)
      ignoredWalletNetworkRef.current = null
      setPendingWalletNetwork(null)
    }
  }, [pendingWalletNetwork])

  const cancelNetworkSwitch = useCallback(() => {
    if (pendingWalletNetwork) {
      ignoredWalletNetworkRef.current = pendingWalletNetwork
      setPendingWalletNetwork(null)
    }
  }, [pendingWalletNetwork])

  const mismatch =
    !checking &&
    walletNetwork !== null &&
    configuredNetwork !== 'unknown' &&
    walletNetwork !== 'unknown' &&
    walletNetwork !== configuredNetwork

  return {
    configuredNetwork,
    walletNetwork,
    pendingWalletNetwork,
    mismatch,
    checking,
    error,
    recheck: checkNetwork,
    confirmNetworkSwitch,
    cancelNetworkSwitch,
  }
}
