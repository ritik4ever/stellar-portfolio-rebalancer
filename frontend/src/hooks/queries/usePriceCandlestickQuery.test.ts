import { describe, expect, it } from 'vitest'
import {
  aggregateCandles,
  countIntervalGaps,
  redactPriceBatchRef,
  type OHLCVCandle,
} from './usePriceCandlestickQuery'

const candles: OHLCVCandle[] = [
  { time: Date.UTC(2026, 0, 5, 0, 15), open: 1, high: 3, low: 0.8, close: 2, volume: 10 },
  { time: Date.UTC(2026, 0, 5, 0, 45), open: 2, high: 4, low: 1.5, close: 3, volume: 20 },
  { time: Date.UTC(2026, 0, 5, 1, 15), open: 3, high: 5, low: 2.5, close: 4, volume: 30 },
  { time: Date.UTC(2026, 0, 6, 1, 15), open: 4, high: 6, low: 3.5, close: 5, volume: 40 },
]

describe('aggregateCandles', () => {
  it('aggregates candles into hourly OHLCV buckets', () => {
    const result = aggregateCandles(candles, '1H')

    expect(result).toHaveLength(3)
    expect(result[0]).toEqual({
      time: Date.UTC(2026, 0, 5, 0, 0),
      open: 1,
      high: 4,
      low: 0.8,
      close: 3,
      volume: 30,
    })
  })

  it('aggregates candles into daily and weekly OHLCV buckets', () => {
    expect(aggregateCandles(candles, '1D')).toEqual([
      { time: Date.UTC(2026, 0, 5, 0, 0), open: 1, high: 5, low: 0.8, close: 4, volume: 60 },
      { time: Date.UTC(2026, 0, 6, 0, 0), open: 4, high: 6, low: 3.5, close: 5, volume: 40 },
    ])

    expect(aggregateCandles(candles, '1W')).toEqual([
      { time: Date.UTC(2026, 0, 5, 0, 0), open: 1, high: 6, low: 0.8, close: 5, volume: 100 },
    ])
  })
})

describe('countIntervalGaps', () => {
  it('returns 0 for contiguous hourly candles', () => {
    const contiguous: OHLCVCandle[] = [
      { time: Date.UTC(2026, 0, 5, 0, 0), open: 1, high: 2, low: 0.9, close: 1.5, volume: 10 },
      { time: Date.UTC(2026, 0, 5, 1, 0), open: 1.5, high: 2.1, low: 1.2, close: 1.8, volume: 12 },
      { time: Date.UTC(2026, 0, 5, 2, 0), open: 1.8, high: 2.2, low: 1.5, close: 2.0, volume: 14 },
    ]
    expect(countIntervalGaps(contiguous, '1H')).toBe(0)
  })

  it('counts missing buckets across 1H and 1D intervals', () => {
    const gappedHourly: OHLCVCandle[] = [
      { time: Date.UTC(2026, 0, 5, 0, 0), open: 1, high: 2, low: 0.9, close: 1.5, volume: 10 },
      { time: Date.UTC(2026, 0, 5, 3, 0), open: 1.5, high: 2.1, low: 1.2, close: 1.8, volume: 12 },
    ]
    expect(countIntervalGaps(gappedHourly, '1H')).toBe(2)

    const gappedDaily: OHLCVCandle[] = [
      { time: Date.UTC(2026, 0, 5, 0, 0), open: 1, high: 2, low: 0.9, close: 1.5, volume: 10 },
      { time: Date.UTC(2026, 0, 7, 0, 0), open: 1.5, high: 2.1, low: 1.2, close: 1.8, volume: 12 },
    ]
    expect(countIntervalGaps(gappedDaily, '1D')).toBe(1)
  })
})

describe('redactPriceBatchRef', () => {
  it('redacts raw request or event identifiers without exposing the full value', () => {
    const raw = 'req_secret_token_9876543210?api_key=should_not_appear'
    const redacted = redactPriceBatchRef(raw)
    expect(redacted).toBe('ref:req_…3210')
    expect(redacted).not.toContain('secret_token')
    expect(redacted).not.toContain('api_key')
  })

  it('generates a deterministic redacted batch reference when raw id is absent', () => {
    const refA = redactPriceBatchRef(undefined, {
      asset: 'XLM',
      interval: '1D',
      candleCount: 30,
      lastCandleTime: Date.UTC(2026, 0, 5, 0, 0),
    })
    const refB = redactPriceBatchRef(null, {
      asset: 'XLM',
      interval: '1D',
      candleCount: 30,
      lastCandleTime: Date.UTC(2026, 0, 5, 0, 0),
    })
    expect(refA).toBe(refB)
    expect(refA).toMatch(/^batch:XLM:1D:…[0-9a-f]{4}$/)
  })
})
