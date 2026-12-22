/**
 * candleGaps.ts — make missing and stale candles explicit.
 *
 * The candlestick chart plots candles on a time axis, so a missing candle shows
 * up as empty space that is easy to misread as "no movement". These helpers let
 * the chart say what is missing and how old the newest candle is, so the
 * visible chart never claims more than the data supports.
 */

import type { CandlestickInterval, OHLCVCandle } from '../hooks/queries/usePriceCandlestickQuery'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Expected spacing between consecutive candle start times (UTC buckets). */
export const INTERVAL_MS: Record<CandlestickInterval, number> = {
    '1H': HOUR_MS,
    '1D': DAY_MS,
    '1W': 7 * DAY_MS,
}

export interface CandleGap {
    /** Start time of the last candle before the gap (ms). */
    after: number
    /** Start time of the first candle after the gap (ms). */
    before: number
    /** Number of whole candles missing between them. */
    missing: number
}

/**
 * Finds runs of missing candles in an ascending, bucket-aligned series.
 * Gaps are reported, never interpolated.
 */
export function findCandleGaps(candles: readonly OHLCVCandle[], interval: CandlestickInterval): CandleGap[] {
    const step = INTERVAL_MS[interval]
    const gaps: CandleGap[] = []
    for (let i = 1; i < candles.length; i++) {
        const prev = candles[i - 1].time
        const next = candles[i].time
        const missing = Math.round((next - prev) / step) - 1
        if (missing >= 1) gaps.push({ after: prev, before: next, missing })
    }
    return gaps
}

/** Start of the UTC bucket containing `time` (weeks start on Monday). */
export function candleBucketStart(time: number, interval: CandlestickInterval): number {
    const date = new Date(time)
    if (interval === '1H') {
        date.setUTCMinutes(0, 0, 0)
        return date.getTime()
    }
    date.setUTCHours(0, 0, 0, 0)
    if (interval === '1D') return date.getTime()
    const day = date.getUTCDay() || 7
    return date.getTime() - (day - 1) * DAY_MS
}

export interface CandleFreshness {
    /** Start time of the newest candle, or null when there are none. */
    latestCandleAt: number | null
    /** Whole candles missing between the newest candle and the current bucket. */
    trailingMissing: number
    /** True when at least one full candle is missing at the end of the series. */
    stale: boolean
}

/**
 * The newest candle normally belongs to the current or previous bucket. If it
 * is older, the source is behind (or the batch is old) and the chart says so.
 */
export function describeCandleFreshness(
    candles: readonly OHLCVCandle[],
    interval: CandlestickInterval,
    now: number = Date.now(),
): CandleFreshness {
    if (candles.length === 0) return { latestCandleAt: null, trailingMissing: 0, stale: false }
    const latest = candles[candles.length - 1].time
    const current = candleBucketStart(now, interval)
    const trailingMissing = Math.max(0, Math.round((current - candleBucketStart(latest, interval)) / INTERVAL_MS[interval]) - 1)
    return { latestCandleAt: latest, trailingMissing, stale: trailingMissing >= 1 }
}

export interface CandleCoverageSummary {
    interval: CandlestickInterval
    gaps: CandleGap[]
    missingCandles: number
    largestGap: CandleGap | null
    freshness: CandleFreshness
    /** Canonical source timestamp (ms): start time of the newest candle, or null when empty. */
    sourceTimestamp: number | null
}

/**
 * Canonical gap, staleness, and source-timestamp summary shared by every
 * consumer of `usePriceCandlestick` so missing candles and source timestamps
 * are observed consistently across views.
 */
export function summarizeCandleCoverage(
    candles: readonly OHLCVCandle[],
    interval: CandlestickInterval,
    now: number = Date.now(),
): CandleCoverageSummary {
    const gaps = findCandleGaps(candles, interval)
    const missingCandles = gaps.reduce((sum, g) => sum + g.missing, 0)
    const largestGap = gaps.reduce<CandleGap | null>(
        (max, g) => (!max || g.missing > max.missing ? g : max),
        null,
    )
    const freshness = describeCandleFreshness(candles, interval, now)
    return {
        interval,
        gaps,
        missingCandles,
        largestGap,
        freshness,
        sourceTimestamp: freshness.latestCandleAt,
    }
}
