import React, { useState, useCallback, useEffect, useRef } from 'react'
import { StellarNetwork, detectWalletNetwork, NETWORK_LABELS } from '../utils/networkDetection'
import { getAdapter } from '../utils/walletAdapters'
import {
  NetworkSwitchOutcome,
  clearNetworkSwitchRecord,
  createNetworkSwitchAttemptId,
  loadNetworkSwitchRecord,
  resolveNetworkSwitchOutcome,
  saveNetworkSwitchRecord,
  updateNetworkSwitchRecord,
  withNetworkSwitchTimeout,
} from '../utils/networkSwitchRecovery'
import {
  isUserRejection,
  networkSwitchPhase,
  redactNetworkSwitchReference,
  reportNetworkSwitch,
  type NetworkSwitchReason,
} from '../utils/networkSwitchTelemetry'

interface NetworkMismatchBannerProps {
  configuredNetwork: StellarNetwork
  walletNetwork: StellarNetwork | null
  walletType?: string
  onDismiss?: () => void
}

const NETWORK_PASSPHRASES: Record<StellarNetwork, string> = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
  standalone: 'Standalone Network ; February 2017',
  futurenet: 'Future Network ; October 2022',
  unknown: '',
}

const NETWORK_GUIDE: Record<string, { action: string; detail: string }> = {
  mainnet: {
    action: 'Switch your wallet to Mainnet',
    detail: 'Open your wallet extension settings and switch the network to "Mainnet" or "Public Global Stellar Network".',
  },
  testnet: {
    action: 'Switch your wallet to Testnet',
    detail: 'Open your wallet extension settings and switch the network to "Testnet" or "Test SDF Network".',
  },
  standalone: {
    action: 'Switch your wallet to Standalone',
    detail: 'Open your wallet extension and switch the network to your local Standalone network.',
  },
  
  unknown: {
    action: 'Check your wallet network',
    detail: 'Open your wallet extension and verify the selected network matches the configured environment.',
  },
}

export const NetworkMismatchBanner: React.FC<NetworkMismatchBannerProps> = ({
  configuredNetwork,
  walletNetwork,
  walletType,
  onDismiss,
}) => {
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)
  const [switchSuccess, setSwitchSuccess] = useState(false)
  const [outcome, setOutcome] = useState<NetworkSwitchOutcome | null>(null)
  const [recoveredFromRestart, setRecoveredFromRestart] = useState(false)
  // Attempt shown to the user; only its redacted form is ever rendered or reported.
  const [attemptId, setAttemptId] = useState<string | null>(null)
  const reference = redactNetworkSwitchReference(attemptId)

  // Guards against interrupted/late wallet answers:
  // - inFlightRef: only one switch request at a time (no duplicate prompts).
  // - generationRef: answers from a superseded attempt or an unmounted banner are ignored.
  // - dismissTimerRef: the delayed dismiss is cancelled on unmount.
  const inFlightRef = useRef(false)
  const generationRef = useRef(0)
  const mountedRef = useRef(true)
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
    }
  }, [])

  const adapter = walletType ? getAdapter(walletType as any) : null
  const supportsProgrammaticSwitch = !!(adapter && 'switchNetwork' in adapter && adapter.switchNetwork)

  const guide = NETWORK_GUIDE[configuredNetwork] ?? NETWORK_GUIDE.unknown
  const configuredLabel = NETWORK_LABELS[configuredNetwork] ?? configuredNetwork
  const walletLabel = walletNetwork ? NETWORK_LABELS[walletNetwork] ?? walletNetwork : 'Unknown'

  const applyOutcome = useCallback((
    resolved: Exclude<NetworkSwitchOutcome, 'pending'>,
    requestError: string | null,
  ) => {
    setOutcome(resolved)
    if (resolved === 'applied') {
      setSwitchError(null)
      setSwitchSuccess(true)
      if (onDismiss) {
        if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
        dismissTimerRef.current = setTimeout(() => {
          dismissTimerRef.current = null
          if (mountedRef.current) onDismiss()
        }, 500)
      }
      return
    }
    if (resolved === 'unconfirmed') {
      setSwitchError(
        `${requestError ? `${requestError} ` : ''}We could not confirm which network your wallet is on, so the switch may or may not have been applied. Execution stays disabled until your wallet is confirmed on ${NETWORK_LABELS[configuredNetwork] ?? configuredNetwork}.`,
      )
      return
    }
    setSwitchError(
      requestError
        ? `${requestError} Your wallet is still on a different network; execution stays disabled until it is switched.`
        : 'Network switch was applied but the wallet still shows the previous network. Please check your wallet settings.',
    )
  }, [configuredNetwork, onDismiss])

  // Restart recovery: if a switch was in flight (or unconfirmed) when the page
  // was reloaded, re-check the wallet instead of re-sending the request.
  useEffect(() => {
    if (!walletType) return
    const record = loadNetworkSwitchRecord()
    if (!record || record.walletType !== walletType || record.targetNetwork !== configuredNetwork) return
    if (record.outcome !== 'pending' && record.outcome !== 'unconfirmed') return

    const generation = ++generationRef.current
    setRecoveredFromRestart(true)
    setAttemptId(record.attemptId)
    void (async () => {
      let detected: StellarNetwork | null = null
      try {
        detected = await detectWalletNetwork(walletType)
      } catch {
        detected = null
      }
      if (!mountedRef.current || generation !== generationRef.current) return
      const resolved = resolveNetworkSwitchOutcome(configuredNetwork, detected)
      if (resolved === 'applied') {
        clearNetworkSwitchRecord()
      } else {
        updateNetworkSwitchRecord(record.attemptId, { outcome: resolved, observedNetwork: detected })
      }
      reportNetworkSwitch({
        attemptId: record.attemptId,
        outcome: resolved,
        targetNetwork: record.targetNetwork,
        fromNetwork: record.fromNetwork,
        observedNetwork: detected,
        walletType: record.walletType,
        reason: resolved === 'applied' ? undefined : resolved === 'unconfirmed' ? 'network-unreadable' : 'network-unchanged',
        recovered: true,
      })
      applyOutcome(resolved, null)
    })()
  }, [walletType, configuredNetwork, applyOutcome])

  const handleSwitchNetwork = useCallback(async () => {
    if (!adapter || !adapter.switchNetwork || !walletType) return
    if (inFlightRef.current) return
    inFlightRef.current = true
    const generation = ++generationRef.current

    setSwitching(true)
    setSwitchError(null)
    setSwitchSuccess(false)
    setOutcome('pending')
    setRecoveredFromRestart(false)

    const attemptId = createNetworkSwitchAttemptId()
    setAttemptId(attemptId)
    const startedAt = Date.now()
    saveNetworkSwitchRecord({
      attemptId,
      walletType,
      targetNetwork: configuredNetwork,
      fromNetwork: walletNetwork,
      observedNetwork: walletNetwork,
      outcome: 'pending',
      startedAt,
      updatedAt: startedAt,
    })
    reportNetworkSwitch({
      attemptId,
      outcome: 'pending',
      targetNetwork: configuredNetwork,
      fromNetwork: walletNetwork,
      observedNetwork: walletNetwork,
      walletType,
    })

    let requestError: string | null = null
    let userRejected = false
    try {
      const passphrase = NETWORK_PASSPHRASES[configuredNetwork] || configuredNetwork
      await withNetworkSwitchTimeout(adapter.switchNetwork(passphrase))
    } catch (err: unknown) {
      requestError = err instanceof Error ? err.message : 'Failed to switch network'
      userRejected = isUserRejection(err)
    }

    // The wallet is the source of truth: a rejected or timed-out request may
    // still have switched networks, so always re-detect before deciding.
    let detected: StellarNetwork | null = null
    try {
      detected = await detectWalletNetwork(walletType)
    } catch {
      detected = null
    }

    // Persist the committed outcome even if the banner was dismissed or
    // unmounted meanwhile, so a reload or the rebalance review sees it. The
    // update is scoped to this attempt id, so it never overwrites a newer one.
    const resolved = resolveNetworkSwitchOutcome(configuredNetwork, detected)
    const reason: NetworkSwitchReason | undefined = resolved === 'applied'
      ? undefined
      : requestError
        ? (userRejected ? 'user-rejected' : 'request-failed')
        : resolved === 'unconfirmed' ? 'network-unreadable' : 'network-unchanged'
    if (resolved === 'applied') {
      if (loadNetworkSwitchRecord()?.attemptId === attemptId) clearNetworkSwitchRecord()
    } else {
      updateNetworkSwitchRecord(attemptId, {
        outcome: resolved,
        observedNetwork: detected,
        detail: requestError ? 'request-failed' : 'network-unchanged',
      })
    }
    // Reported even if the banner is gone, so operators see every outcome.
    reportNetworkSwitch({
      attemptId,
      outcome: resolved,
      targetNetwork: configuredNetwork,
      fromNetwork: walletNetwork,
      observedNetwork: detected,
      walletType,
      reason,
    })

    inFlightRef.current = false
    if (!mountedRef.current) return
    setSwitching(false)
    // Late answer for a superseded attempt: the newer attempt owns the outcome UI.
    if (generation !== generationRef.current) return
    applyOutcome(resolved, requestError)
  }, [adapter, configuredNetwork, walletType, walletNetwork, applyOutcome])

  const configuredLabelLower = configuredLabel.toLowerCase()
  const switchLabel = configuredNetwork === 'unknown'
    ? 'Switch network'
    : `Switch to ${configuredLabelLower}`

  if (switchSuccess) {
    // Committed: keep a short, announced confirmation with the reference until
    // the parent dismisses the banner.
    return (
      <p
        role="status"
        aria-live="polite"
        data-testid="network-switch-reference"
        data-phase="committed"
        className="p-3 border rounded-lg text-sm bg-green-50 dark:bg-green-900/30 border-green-300 dark:border-green-700 text-green-800 dark:text-green-300"
      >
        Committed: your wallet is now on {configuredLabel}. Reference: <code>{reference}</code>
      </p>
    )
  }

  const phase = outcome ? networkSwitchPhase(outcome) : null
  const phaseText = outcome === 'pending'
    ? 'Pending: waiting for your wallet to respond. Execution stays disabled until the switch is committed.'
    : outcome === 'rejected'
      ? 'Not committed: the wallet did not switch networks.'
      : outcome === 'unconfirmed'
        ? 'Not committed: the wallet network could not be confirmed.'
        : null

  return (
    <div
      className="p-4 border rounded-lg bg-amber-50 dark:bg-amber-900/30 border-amber-300 dark:border-amber-700"
      role="alert"
    >
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <p className="font-semibold text-amber-800 dark:text-amber-300">
            Wallet network mismatch
          </p>
          <p className="text-sm text-amber-700 dark:text-amber-400 mt-1">
            Your wallet is connected to <strong>{walletLabel}</strong>, but this
            application expects <strong>{configuredLabel}</strong>.
          </p>
          <p className="text-sm text-amber-700 dark:text-amber-400 mt-1">
            Transactions will fail until the network is switched.
          </p>
          {recoveredFromRestart && (
            <p className="text-sm text-amber-700 dark:text-amber-400 mt-1" data-testid="network-switch-recovered">
              A network switch was still in progress when the page reloaded. We re-checked your wallet instead of sending the request again.
            </p>
          )}
          <p className="sr-only" role="status" aria-live="polite" data-testid="network-switch-outcome" data-outcome={outcome ?? 'none'}>
            {outcome === 'pending' ? `Waiting for your wallet to respond to the network switch. Reference ${reference}.` : ''}
          </p>
          {supportsProgrammaticSwitch ? (
            <div className="mt-3">
              <button
                type="button"
                onClick={handleSwitchNetwork}
                disabled={switching}
                className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:focus-visible:ring-offset-gray-900"
              >
                {switching ? 'Switching...' : switchLabel}
              </button>
              {switchError && (
                <p className="mt-2 text-sm text-red-600 dark:text-red-400">{switchError}</p>
              )}
              {phase && phaseText && (
                <p
                  className="mt-2 text-xs text-amber-800 dark:text-amber-300"
                  data-testid="network-switch-reference"
                  data-phase={phase}
                >
                  {phaseText} Reference: <code>{reference}</code>
                </p>
              )}
            </div>
          ) : (
            <div className="mt-3">
              <p className="text-sm text-amber-700 dark:text-amber-400 mb-1 font-medium">
                {guide.action}
              </p>
              <p className="text-sm text-amber-700 dark:text-amber-400">
                {guide.detail}
              </p>
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <a
              href="https://github.com/bytebunders/stellar-portfolio-rebalancer/docs/WALLET_TROUBLESHOOTING.md"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-blue-600 dark:text-blue-400 underline hover:text-blue-800"
            >
              Wallet troubleshooting guide
            </a>
          </div>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="text-amber-500 hover:text-amber-700 dark:hover:text-amber-300 shrink-0"
            aria-label="Dismiss network mismatch warning"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}
