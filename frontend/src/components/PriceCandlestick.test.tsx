import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import PriceCandlestick from './PriceCandlestick'

const mocks = vi.hoisted(() => ({
  usePriceCandlestick: vi.fn(),
  useRebalanceHistory: vi.fn(),
  useTheme: vi.fn(),
}))

vi.mock('../hooks/queries/usePriceCandlestickQuery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/queries/usePriceCandlestickQuery')>()
  return {
    ...actual,
    usePriceCandlestick: mocks.usePriceCandlestick,
  }
})

vi.mock('../hooks/queries/useHistoryQuery', () => ({
  useRebalanceHistory: mocks.useRebalanceHistory,
}))

vi.mock('../context/ThemeContext', () => ({
  useTheme: mocks.useTheme,
}))

vi.mock('recharts', () => ({
  ComposedChart: ({ children, data }: any) => (
    <div data-testid="composed-chart" data-candle-count={data.length}>{children}</div>
  ),
  Bar: ({ shape }: any) => <div data-testid="bar" />,
  XAxis: () => <div data-testid="x-axis" />,
  YAxis: () => <div data-testid="y-axis" />,
  CartesianGrid: () => <div data-testid="cartesian-grid" />,
  Tooltip: () => <div data-testid="tooltip" />,
  ReferenceLine: () => <div data-testid="reference-line" />,
  ReferenceDot: () => <div data-testid="reference-dot" />,
  ResponsiveContainer: ({ children }: any) => (
    <div data-testid="responsive-container">{children}</div>
  ),
}))

const CANDLES_1H = Array.from({ length: 24 }, (_, i) => ({
  time: Date.now() - (23 - i) * 3600000,
  open: 0.12 + Math.random() * 0.01,
  high: 0.13 + Math.random() * 0.01,
  low: 0.11 + Math.random() * 0.01,
  close: 0.125 + Math.random() * 0.01,
  volume: 10000 + Math.random() * 5000,
}))

const CANDLES_1D = Array.from({ length: 30 }, (_, i) => ({
  time: Date.now() - (29 - i) * 86400000,
  open: 0.12 + Math.random() * 0.02,
  high: 0.14 + Math.random() * 0.02,
  low: 0.10 + Math.random() * 0.02,
  close: 0.125 + Math.random() * 0.02,
  volume: 100000 + Math.random() * 50000,
}))

beforeEach(() => {
  cleanup()
  vi.restoreAllMocks()
  sessionStorage.clear()
  mocks.useTheme.mockReturnValue({ isDark: false })
  mocks.useRebalanceHistory.mockReturnValue({
    data: { history: [] },
    isLoading: false,
    error: null,
  })
  mocks.usePriceCandlestick.mockReturnValue({
    data: { asset: 'XLM', interval: '1D', candles: CANDLES_1D },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  })
})

describe('PriceCandlestick', () => {
  it('renders the chart with asset name', () => {
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByText('XLM Price')).toBeTruthy()
  })

  it('renders interval toggle buttons', () => {
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByText('1H')).toBeTruthy()
    expect(screen.getByText('1D')).toBeTruthy()
    expect(screen.getByText('1W')).toBeTruthy()
    expect(screen.queryByText('4H')).not.toBeInTheDocument()
  })

  it('re-renders with correct data when timeframe changes', () => {
    render(<PriceCandlestick asset="XLM" />)

    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1H', candles: CANDLES_1H },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    })

    fireEvent.click(screen.getByText('1H'))

    expect(mocks.usePriceCandlestick).toHaveBeenLastCalledWith('XLM', '1H')
    expect(screen.getByTestId('composed-chart').getAttribute('data-candle-count')).toBe('24')
  })

  it('persists last-selected interval in sessionStorage', () => {
    const { rerender } = render(<PriceCandlestick asset="XLM" />)

    fireEvent.click(screen.getByText('1W'))

    expect(mocks.usePriceCandlestick).toHaveBeenLastCalledWith('XLM', '1W')
    expect(sessionStorage.getItem('priceCandlestickInterval')).toBe('1W')
  })

  it('shows loading state', () => {
    mocks.usePriceCandlestick.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      refetch: vi.fn(),
    })
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByLabelText('Loading candlestick chart')).toBeTruthy()
  })

  it('shows error state', () => {
    mocks.usePriceCandlestick.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: vi.fn(),
    })
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByText(/Failed to load price chart/)).toBeTruthy()
  })

  describe('interval gaps and source timestamps', () => {
    const HOUR = 3600000
    const currentHour = () => {
      const d = new Date()
      d.setUTCMinutes(0, 0, 0)
      return d.getTime()
    }
    const mk = (time: number) => ({ time, open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 1 })

    it('reports a missing candle in a short interval instead of hiding it', () => {
      sessionStorage.setItem('priceCandlestickInterval', '1H')
      const now = currentHour()
      // Hours -4, -3, (missing -2), -1, 0
      const candles = [4, 3, 1, 0].map((h) => mk(now - h * HOUR))
      mocks.usePriceCandlestick.mockReturnValue({
        data: { asset: 'XLM', interval: '1H', candles },
        isLoading: false, isError: false, isFetching: false, refetch: vi.fn(), dataUpdatedAt: Date.now(),
      })
      render(<PriceCandlestick asset="XLM" />)

      const gaps = screen.getByTestId('candlestick-gaps')
      expect(gaps.getAttribute('data-missing')).toBe('1')
      expect(gaps.textContent).toMatch(/1 1H candle missing/)
      expect(gaps.textContent).toMatch(/not interpolated/)
      expect(screen.getByTestId('candlestick-source').textContent).toMatch(/Latest 1H candle:.*fetched/)
      expect(screen.queryByTestId('candlestick-stale')).toBeNull()
      expect(screen.getByRole('img').getAttribute('aria-label')).toMatch(/4 candles, 1 missing/)
    })

    it('flags an old batch whose newest candle is behind the current interval', () => {
      sessionStorage.setItem('priceCandlestickInterval', '1H')
      const now = currentHour()
      const candles = [8, 7, 6, 5].map((h) => mk(now - h * HOUR))
      mocks.usePriceCandlestick.mockReturnValue({
        data: { asset: 'XLM', interval: '1H', candles },
        isLoading: false, isError: false, isFetching: false, refetch: vi.fn(),
      })
      render(<PriceCandlestick asset="XLM" />)
      const stale = screen.getByTestId('candlestick-stale')
      expect(stale.getAttribute('data-trailing-missing')).toBe('4')
      expect(stale.textContent).toMatch(/price source may be delayed/)
    })

    it('does not show an older 1D batch under the 1H label after a range switch', () => {
      render(<PriceCandlestick asset="XLM" />)
      expect(screen.getByTestId('composed-chart').getAttribute('data-candle-count')).toBe('30')

      // Switching to 1H while the hook still holds the 1D batch and is refetching.
      mocks.usePriceCandlestick.mockReturnValue({
        data: { asset: 'XLM', interval: '1D', candles: CANDLES_1D },
        isLoading: false, isError: false, isFetching: true, refetch: vi.fn(),
      })
      fireEvent.click(screen.getByText('1H'))
      expect(screen.queryByTestId('composed-chart')).toBeNull()
      expect(screen.getByLabelText('Loading candlestick chart')).toBeTruthy()
    })

    it('reports a mismatched batch explicitly once fetching stops (e.g. after a restart)', () => {
      sessionStorage.setItem('priceCandlestickInterval', '1H')
      const refetch = vi.fn()
      mocks.usePriceCandlestick.mockReturnValue({
        data: { asset: 'XLM', interval: '1D', candles: CANDLES_1D },
        isLoading: false, isError: false, isFetching: false, refetch,
      })
      render(<PriceCandlestick asset="XLM" />)

      expect(mocks.usePriceCandlestick).toHaveBeenLastCalledWith('XLM', '1H')
      expect(screen.queryByTestId('composed-chart')).toBeNull()
      expect(screen.getByTestId('candlestick-batch-mismatch').textContent).toMatch(/different range \(1D\).*not shown as 1H/)
      fireEvent.click(screen.getByText('Load 1H candles'))
      expect(refetch).toHaveBeenCalled()
    })
  })
})

