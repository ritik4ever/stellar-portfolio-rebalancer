import { useQuery } from '@tanstack/react-query'
import { api, ENDPOINTS } from '../../config/api'

// ── types ──────────────────────────────────────────────────────────────────────

export type CandlestickInterval = '1H' | '1D' | '1W'

export interface OHLCVCandle {
    /** Unix timestamp in milliseconds */
    time: number
    open: number
    high: number
    low: number
    close: number
    volume: number
}

export interface PriceChartResponse {
    asset: string
    interval: CandlestickInterval
    candles: OHLCVCandle[]
    /** Optional raw request identifier from backend (redacted before display) */
    requestId?: string
    /** Optional raw event identifier from backend (redacted before display) */
    eventId?: string
    /** Redacted event or request reference safe for UI/operator display */
    requestRef?: string
}

// ── query keys ─────────────────────────────────────────────────────────────────

export const candlestickKeys = {
    all: ['price-chart'] as const,
    asset: (asset: string) => [...candlestickKeys.all, asset] as const,
    chart: (asset: string, interval: CandlestickInterval) =>
        [...candlestickKeys.asset(asset), interval] as const,
}

// ── interval → query param ─────────────────────────────────────────────────────

export const INTERVAL_PARAMS: Record<CandlestickInterval, string> = {
    '1H': '1h',
    '1D': '1d',
    '1W': '1w',
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS

export const INTERVAL_STEP_MS: Record<CandlestickInterval, number> = {
    '1H': HOUR_MS,
    '1D': DAY_MS,
    '1W': WEEK_MS,
}

/**
 * Count missing interval buckets between consecutive sorted candles.
 */
export function countIntervalGaps(
    candles: OHLCVCandle[],
    interval: CandlestickInterval
): number {
    if (candles.length < 2) return 0
    const stepMs = INTERVAL_STEP_MS[interval]
    let gaps = 0
    for (let i = 1; i < candles.length; i++) {
        const delta = candles[i].time - candles[i - 1].time
        if (delta > stepMs) {
            gaps += Math.floor((delta - 1) / stepMs)
        }
    }
    return gaps
}

/**
 * Produce a redacted event/request reference safe for UI and operator logs.
 * Never exposes full raw request IDs, tokens, or query parameters.
 */
export function redactPriceBatchRef(
    rawRef?: string | null,
    fallback?: {
        asset: string
        interval: CandlestickInterval
        candleCount?: number
        lastCandleTime?: number
    }
): string {
    const cleaned = typeof rawRef === 'string'
        ? rawRef.trim().split(/[?#\s]/)[0]
        : ''

    if (cleaned.length > 0) {
        if (cleaned.length > 8) {
            return `ref:${cleaned.slice(0, 4)}…${cleaned.slice(-4)}`
        }
        if (cleaned.length > 4) {
            return `ref:${cleaned.slice(0, 2)}…${cleaned.slice(-2)}`
        }
        return 'ref:***'
    }

    if (fallback) {
        const seed = `${fallback.asset}:${fallback.interval}:${fallback.candleCount ?? 0}:${fallback.lastCandleTime ?? 0}`
        let hash = 0
        for (let i = 0; i < seed.length; i++) {
            hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
        }
        const shortHash = (hash >>> 0).toString(16).padStart(4, '0').slice(-4)
        return `batch:${fallback.asset}:${fallback.interval}:…${shortHash}`
    }

    return 'ref:redacted'
}

function bucketStart(time: number, interval: CandlestickInterval): number {
    const date = new Date(time)
    if (interval === '1H') {
        date.setUTCMinutes(0, 0, 0)
        return date.getTime()
    }
    if (interval === '1D') {
        date.setUTCHours(0, 0, 0, 0)
        return date.getTime()
    }

    date.setUTCHours(0, 0, 0, 0)
    const day = date.getUTCDay() || 7
    return date.getTime() - (day - 1) * DAY_MS
}

export function aggregateCandles(
    candles: OHLCVCandle[],
    interval: CandlestickInterval
): OHLCVCandle[] {
    const buckets = new Map<number, OHLCVCandle>()

    for (const candle of candles) {
        const time = bucketStart(candle.time, interval)
        const current = buckets.get(time)

        if (!current) {
            buckets.set(time, { ...candle, time })
            continue
        }

        current.high = Math.max(current.high, candle.high)
        current.low = Math.min(current.low, candle.low)
        current.close = candle.close
        current.volume += candle.volume
    }

    return Array.from(buckets.values()).sort((a, b) => a.time - b.time)
}

// ── response validation ────────────────────────────────────────────────────────

/** Maps an interval string from the API ("1h", "1H", "1d" …) to the UI interval, or null. */
export function normalizeResponseInterval(raw: unknown): CandlestickInterval | null {
    if (typeof raw !== 'string') return null
    const upper = raw.trim().toUpperCase()
    return upper === '1H' || upper === '1D' || upper === '1W' ? upper : null
}

export class CandlestickIntervalMismatchError extends Error {
    constructor(requested: CandlestickInterval, received: string) {
        super(`Price service returned ${received} candles for a ${requested} request; not displaying them.`)
        this.name = 'CandlestickIntervalMismatchError'
    }
}

// ── hook ───────────────────────────────────────────────────────────────────────

export function usePriceCandlestick(
    asset: string | null,
    interval: CandlestickInterval
) {
    return useQuery({
        queryKey: candlestickKeys.chart(asset ?? '', interval),
        queryFn: async (): Promise<PriceChartResponse> => {
            const raw = await api.get<PriceChartResponse>(
                ENDPOINTS.PRICE_CHART(asset!),
                { interval: INTERVAL_PARAMS[interval] }
            )
            // A response labelled with a different interval (e.g. an older batch
            // served after a range switch) must not be shown as this interval.
            if (raw?.interval !== undefined && raw?.interval !== null) {
                const received = normalizeResponseInterval(raw.interval)
                if (received !== interval) {
                    throw new CandlestickIntervalMismatchError(interval, String(raw.interval))
                }
            }
            // Normalise: ensure time is ms, sort ascending
            const candles: OHLCVCandle[] = (raw.candles ?? [])
                .map((c: any) => ({
                    time:   typeof c.time === 'number' && c.time < 1e12 ? c.time * 1000 : Number(c.time),
                    open:   Number(c.open),
                    high:   Number(c.high),
                    low:    Number(c.low),
                    close:  Number(c.close),
                    volume: Number(c.volume ?? 0),
                }))
                .filter((c) => Number.isFinite(c.time) && c.high >= c.low)
                .sort((a, b) => a.time - b.time)
            return { asset: asset!, interval, candles: aggregateCandles(candles, interval) }
        },
        enabled: !!asset,
        staleTime: 60_000,
        refetchInterval: 60_000,
        // Keep showing the previous result only while refetching the *same*
        // asset and interval. After a range switch the old batch is not carried
        // over under the new interval label.
        placeholderData: (prev) =>
            prev && prev.asset === asset && prev.interval === interval ? prev : undefined,
    })
}
