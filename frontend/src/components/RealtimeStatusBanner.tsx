import React, { useEffect, useState } from 'react'
import { Radio, WifiOff, RefreshCw } from 'lucide-react'
import { useRealtimeConnection } from '../context/RealtimeConnectionContext'

const RETRY_REENABLE_MS = 5000

const RealtimeStatusBanner: React.FC = () => {
    const { state, reconnect, reconnectInfo } = useRealtimeConnection()
    const [retryRequested, setRetryRequested] = useState(false)

    useEffect(() => {
        setRetryRequested(false)
    }, [state])

    useEffect(() => {
        if (!retryRequested) return
        const timer = setTimeout(() => setRetryRequested(false), RETRY_REENABLE_MS)
        return () => clearTimeout(timer)
    }, [retryRequested])

    if (state === 'connected') {
        return (
            <div
                data-testid="realtime-status-banner"
                className="pointer-events-none fixed top-3 right-3 left-3 sm:left-auto z-40 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800 shadow-sm dark:border-green-800 dark:bg-green-950/60 dark:text-green-200"
                role="status"
                aria-live="polite"
                title="Backend WebSocket is connected; live push updates are active when the server sends them."
            >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Radio className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0 break-words font-medium">Live updates</span>
                </div>
            </div>
        )
    }

    const label =
        state === 'connecting'
            ? 'Connecting to live updates\u2026'
            : state === 'reconnecting'
              ? reconnectInfo
                  ? `Reconnecting (${reconnectInfo.attempt}/${reconnectInfo.maxAttempts})\u2026`
                  : 'Reconnecting to live updates\u2026'
              : state === 'paused'
                ? 'Live updates paused'
                : 'Live updates disconnected'

    const barClass =
        state === 'disconnected'
            ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/60 dark:text-red-100'
            : state === 'paused'
              ? 'border-slate-200 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-100'
              : 'border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/55 dark:text-amber-100'

    const retrySeconds =
        reconnectInfo?.nextRetryMs != null
            ? Math.max(1, Math.round(reconnectInfo.nextRetryMs / 1000))
            : null

    const buttonClass =
        state === 'disconnected'
            ? 'bg-white/85 text-red-900 ring-red-200 dark:bg-red-900/40 dark:text-red-50 dark:ring-red-700'
            : 'bg-white/85 text-amber-900 ring-amber-200 dark:bg-amber-900/40 dark:text-amber-50 dark:ring-amber-700'

    const retryDisabled = retryRequested || state === 'connecting'

    const handleRetry = () => {
        if (retryDisabled) return
        setRetryRequested(true)
        reconnect()
    }

    return (
        <div
            data-testid="realtime-status-banner"
            data-state={state}
            className={`pointer-events-none fixed top-3 right-3 left-3 sm:left-auto z-40 max-w-[calc(100vw-1.5rem)] rounded-2xl border px-3 py-2 text-xs shadow-sm ${barClass}`}
            role="alert"
            aria-live="assertive"
        >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words font-medium">{label}</span>
                {retrySeconds != null && (
                    <span className="min-w-0 break-words opacity-70">retrying in about {retrySeconds}s</span>
                )}
                <button
                    type="button"
                    onClick={handleRetry}
                    disabled={retryDisabled}
                    aria-busy={retryDisabled}
                    className={`pointer-events-auto ml-auto sm:ml-1 inline-flex max-w-full shrink-0 items-center gap-1 rounded-lg px-2 py-1 ring-1 transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60 ${buttonClass}`}
                >
                    <RefreshCw className="h-3 w-3 shrink-0" aria-hidden />
                    <span>Retry</span>
                </button>
            </div>
        </div>
    )
}

export default RealtimeStatusBanner
