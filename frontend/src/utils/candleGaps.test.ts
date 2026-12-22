import { describe, expect, it } from 'vitest'
import { candleBucketStart, describeCandleFreshness, findCandleGaps, INTERVAL_MS, summarizeCandleCoverage } from './candleGaps'
import type { OHLCVCandle } from '../hooks/queries/usePriceCandlestickQuery'

const H = INTERVAL_MS['1H']
const base = Date.UTC(2026, 3, 1, 0, 0)
const candle = (time: number): OHLCVCandle => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 0 })

describe('findCandleGaps', () => {
  it('reports a single missing candle in a short interval', () => {
    const series = [0, 1, 3, 4].map((i) => candle(base + i * H))
    expect(findCandleGaps(series, '1H')).toEqual([{ after: base + H, before: base + 3 * H, missing: 1 }])
  })

  it('counts multi-candle gaps and ignores a continuous series', () => {
    expect(findCandleGaps([candle(base), candle(base + 5 * H)], '1H')).toEqual([{ after: base, before: base + 5 * H, missing: 4 }])
    expect(findCandleGaps([0, 1, 2].map((i) => candle(base + i * H)), '1H')).toEqual([])
    expect(findCandleGaps([], '1D')).toEqual([])
  })

  it('uses the interval spacing (no false gaps for daily or weekly series)', () => {
    const D = INTERVAL_MS['1D']
    expect(findCandleGaps([0, 1, 2].map((i) => candle(base + i * D)), '1D')).toEqual([])
    expect(findCandleGaps([candle(base), candle(base + 2 * D)], '1D')[0].missing).toBe(1)
    expect(findCandleGaps([candle(base), candle(base + INTERVAL_MS['1W'])], '1W')).toEqual([])
  })
})

describe('describeCandleFreshness', () => {
  it('is fresh when the newest candle is in the current or previous bucket', () => {
    const now = base + 10 * H + 20 * 60_000
    expect(describeCandleFreshness([candle(base + 10 * H)], '1H', now)).toMatchObject({ stale: false, trailingMissing: 0 })
    expect(describeCandleFreshness([candle(base + 9 * H)], '1H', now)).toMatchObject({ stale: false, trailingMissing: 0 })
  })

  it('flags trailing missing candles (old batch or delayed source)', () => {
    const now = base + 10 * H + 5 * 60_000
    expect(describeCandleFreshness([candle(base + 6 * H)], '1H', now)).toMatchObject({
      stale: true, trailingMissing: 3, latestCandleAt: base + 6 * H,
    })
  })

  it('handles empty series', () => {
    expect(describeCandleFreshness([], '1D', base)).toEqual({ latestCandleAt: null, trailingMissing: 0, stale: false })
  })
})

describe('candleBucketStart', () => {
  it('aligns weeks to Monday UTC', () => {
    const thursday = Date.UTC(2026, 3, 2, 15) // 2026-04-02 is a Thursday
    expect(new Date(candleBucketStart(thursday, '1W')).toISOString()).toBe('2026-03-30T00:00:00.000Z')
  })
})

describe('summarizeCandleCoverage', () => {
  it('returns canonical gap, largestGap, freshness, and sourceTimestamp for a short interval', () => {
    const series = [0, 1, 3, 4].map((i) => candle(base + i * H))
    const summary = summarizeCandleCoverage(series, '1H', base + 4 * H + 10 * 60_000)

    expect(summary).toEqual({
      interval: '1H',
      gaps: [{ after: base + H, before: base + 3 * H, missing: 1 }],
      missingCandles: 1,
      largestGap: { after: base + H, before: base + 3 * H, missing: 1 },
      freshness: { latestCandleAt: base + 4 * H, trailingMissing: 0, stale: false },
      sourceTimestamp: base + 4 * H,
    })
  })
})
