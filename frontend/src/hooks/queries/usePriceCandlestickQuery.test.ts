import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '../../config/api'
import {
  aggregateCandles,
  CandlestickIntervalMismatchError,
  normalizeResponseInterval,
  usePriceCandlestick,
  type CandlestickInterval,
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

describe('usePriceCandlestick — range switches and late batches', () => {
  afterEach(() => vi.restoreAllMocks())

  function setup(initial: CandlestickInterval) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children)
    return renderHook(({ interval }) => usePriceCandlestick('XLM', interval), { wrapper, initialProps: { interval: initial } })
  }

  it('does not carry the previous range batch over to a newly selected range', async () => {
    let resolveHourly!: (v: unknown) => void
    vi.spyOn(api, 'get').mockImplementation((_endpoint: string, params?: Record<string, string>) => {
      if (params?.interval === '1d') {
        return Promise.resolve({ asset: 'XLM', interval: '1d', candles: [{ time: Date.UTC(2026, 0, 5), open: 1, high: 2, low: 1, close: 2, volume: 1 }] }) as any
      }
      return new Promise((resolve) => { resolveHourly = resolve }) as any
    })

    const { result, rerender } = setup('1D')
    await waitFor(() => expect(result.current.data?.interval).toBe('1D'))

    rerender({ interval: '1H' })
    // While the 1H request is outstanding, the 1D batch is not presented as 1H.
    await waitFor(() => expect(result.current.isFetching).toBe(true))
    expect(result.current.data).toBeUndefined()

    resolveHourly({ asset: 'XLM', interval: '1h', candles: [{ time: Date.UTC(2026, 0, 5, 3), open: 1, high: 2, low: 1, close: 2, volume: 1 }] })
    await waitFor(() => expect(result.current.data?.interval).toBe('1H'))
    expect(result.current.data?.candles).toHaveLength(1)
  })

  it('keeps a late response for the old range in its own cache entry', async () => {
    let resolveDaily!: (v: unknown) => void
    vi.spyOn(api, 'get').mockImplementation((_endpoint: string, params?: Record<string, string>) => {
      if (params?.interval === '1d') return new Promise((resolve) => { resolveDaily = resolve }) as any
      return Promise.resolve({ asset: 'XLM', interval: '1h', candles: [{ time: Date.UTC(2026, 0, 5, 3), open: 1, high: 2, low: 1, close: 2, volume: 1 }] }) as any
    })

    const { result, rerender } = setup('1D')
    await waitFor(() => expect(resolveDaily).toBeTypeOf('function'))
    rerender({ interval: '1H' })
    await waitFor(() => expect(result.current.data?.interval).toBe('1H'))

    // The delayed 1D batch lands after the switch: the 1H view is unchanged.
    resolveDaily({ asset: 'XLM', interval: '1d', candles: [] })
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.data?.interval).toBe('1H')
    expect(result.current.data?.candles).toHaveLength(1)
  })

  it('rejects a response labelled with a different interval than requested', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ asset: 'XLM', interval: '1d', candles: [] } as any)
    const { result } = setup('1H')
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(CandlestickIntervalMismatchError)
    expect(normalizeResponseInterval('1h')).toBe('1H')
    expect(normalizeResponseInterval('5m')).toBeNull()
  })

  it('attaches canonical coverage and sourceTimestamp for a missing candle in a short interval', async () => {
    const t0 = Date.UTC(2026, 0, 5, 10, 0)
    const HOUR = 60 * 60 * 1000
    vi.spyOn(api, 'get').mockResolvedValue({
      asset: 'XLM',
      interval: '1h',
      candles: [
        { time: t0, open: 1, high: 2, low: 1, close: 1.5, volume: 10 },
        // t0 + 1*HOUR is missing
        { time: t0 + 2 * HOUR, open: 1.5, high: 2.2, low: 1.4, close: 2, volume: 12 },
      ],
    } as any)

    const { result } = setup('1H')
    await waitFor(() => expect(result.current.data?.interval).toBe('1H'))

    expect(result.current.data?.sourceTimestamp).toBe(t0 + 2 * HOUR)
    expect(result.current.data?.coverage?.missingCandles).toBe(1)
    expect(result.current.data?.coverage?.largestGap).toEqual({
      after: t0,
      before: t0 + 2 * HOUR,
      missing: 1,
    })
  })
})
