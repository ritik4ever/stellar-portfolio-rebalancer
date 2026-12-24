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

vi.mock('recharts', async () => {
  const React = await import('react')
  const chartChild = (children: any, data: any) =>
    React.Children.map(children, (child: any) =>
      React.isValidElement(child) ? React.cloneElement(child as any, { __chartData: data }) : child,
    )
  const ComposedChart = ({ children, data }: any) => (
    <div data-testid="composed-chart" data-candle-count={data.length}>
      {chartChild(children, data)}
    </div>
  )
  const Bar = ({ shape, __chartData }: any) => {
    if (typeof shape === 'function' && __chartData?.length) {
      const first = __chartData[0]
      return (
        <svg data-testid="bar">
          {__chartData.map((payload: any, i: number) => (
            <React.Fragment key={i}>
              {shape({ x: i * 10, width: i === 0 ? 0 : 12, payload })}
            </React.Fragment>
          ))}
          <React.Fragment key="empty">{shape({})}</React.Fragment>
          <React.Fragment key="zero">{shape({ payload: { ...first, _priceRange: 0 } })}</React.Fragment>
          <React.Fragment key="nan">{shape({ payload: { ...first, _priceRange: Number.NaN } })}</React.Fragment>
        </svg>
      )
    }
    return <div data-testid="bar" />
  }
  const Tooltip = ({ content, __chartData }: any) => {
    if (!content) return null
    const items = __chartData ?? []
    const renderWith = (active: boolean, payload: any[]) =>
      React.cloneElement(content, { active, payload })
    return (
      <div data-testid="tooltip">
        {items.map((item: any, i: number) => (
          <React.Fragment key={i}>{renderWith(true, [{ payload: item }])}</React.Fragment>
        ))}
        <React.Fragment key="null">{renderWith(true, [{ payload: null }])}</React.Fragment>
        <React.Fragment key="empty">{renderWith(true, [])}</React.Fragment>
        <React.Fragment key="inactive">
          {renderWith(false, items.length ? [{ payload: items[0] }] : [])}
        </React.Fragment>
      </div>
    )
  }
  const XAxis = ({ tickFormatter }: any) => (
    <div data-testid="x-axis">
      {tickFormatter ? String(tickFormatter(Number.NaN)) + String(tickFormatter(1700000000000)) : null}
    </div>
  )
  const YAxis = ({ tickFormatter }: any) => (
    <div data-testid="y-axis">
      {tickFormatter
        ? [Number.NaN, 0.5, 5, 1500].map((v) => String(tickFormatter(v))).join('|')
        : null}
    </div>
  )
  return {
    ComposedChart,
    Bar,
    XAxis,
    YAxis,
    CartesianGrid: () => <div data-testid="cartesian-grid" />,
    Tooltip,
    ReferenceLine: () => <div data-testid="reference-line" />,
    ReferenceDot: () => <div data-testid="reference-dot" />,
    ResponsiveContainer: ({ children }: any) => (
      <div data-testid="responsive-container">{children}</div>
    ),
  }
})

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

  it('renders custom candles and tooltips across price and volume ranges in dark mode', () => {
    mocks.useTheme.mockReturnValue({ isDark: true })
    const now = Date.now()
    const HOUR = 3600000
    const candles = [
      { time: now - 3 * HOUR, open: 0, high: 0.01, low: 0, close: 0, volume: 0 },
      { time: now - 2 * HOUR, open: 1, high: 1500, low: 0.5, close: 0.5, volume: 2_500_000 },
      { time: now - HOUR, open: 1, high: 2, low: 0.5, close: 2, volume: 5000 },
      { time: now, open: 2, high: 2.5, low: 1.5, close: 2.2, volume: 500 },
    ]
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1D', candles },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: Date.now(),
    })
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByTestId('bar')).toBeTruthy()
    expect(screen.getByTestId('tooltip')).toBeTruthy()
    expect(screen.getByTestId('y-axis').textContent).toContain('—')
  })

  it('shows portfolio creation marker and interactive rebalance events', () => {
    mocks.useTheme.mockReturnValue({ isDark: true })
    sessionStorage.setItem('priceCandlestickInterval', '1H')
    const base = new Date()
    base.setUTCMinutes(0, 0, 0)
    const t = base.getTime()
    const HOUR = 3600000
    const candles = [4, 3, 2, 1, 0].map((h) => ({
      time: t - h * HOUR,
      open: 1,
      high: 1.2,
      low: 0.8,
      close: 1.1,
      volume: 100,
    }))
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1H', candles },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    })
    const events = [
      { id: 'ev-1', timestamp: new Date(t - HOUR).toISOString(), status: 'completed', trades: 2, gasUsed: '0.01 XLM', trigger: 'scheduled', details: { foo: 'bar' } },
      { id: 'ev-2', timestamp: new Date(t - 2 * HOUR).toISOString(), status: 'failed', details: {} },
      { id: 'ev-3', timestamp: new Date(t).toISOString(), status: 'pending', trades: 3, trigger: 'manual' },
      { id: 'ev-4', timestamp: new Date(t - 10 * HOUR).toISOString(), status: 'completed', trades: 1, trigger: 'old' },
      { id: 'ev-5', timestamp: 'invalid', status: 'completed', trades: 1, trigger: 'bad' },
    ]
    mocks.useRebalanceHistory.mockReturnValue({
      data: { history: events },
      isLoading: false,
      error: null,
    })
    const onRebalanceClick = vi.fn()
    render(
      <PriceCandlestick
        asset="XLM"
        portfolioCreatedAt={new Date(t - 2 * HOUR).toISOString()}
        portfolioId="p1"
        onRebalanceClick={onRebalanceClick}
      />,
    )
    expect(screen.getByText(/Portfolio created/)).toBeTruthy()
    const eventButtons = screen.getAllByRole('button', { name: /Rebalance event on/ })
    expect(eventButtons.length).toBe(3)
    eventButtons.forEach((button, index) => {
      fireEvent.click(button)
      expect(screen.getByRole('region', { name: 'Rebalance event detail' })).toBeTruthy()
      if (index === 0) expect(screen.getByText(/More details/)).toBeTruthy()
      fireEvent.click(button)
      expect(screen.queryByRole('region', { name: 'Rebalance event detail' })).toBeNull()
    })
    expect(onRebalanceClick).toHaveBeenCalledTimes(6)
  })

  it('handles flat weekly candles with zero price range', () => {
    sessionStorage.setItem('priceCandlestickInterval', '1W')
    const now = Date.now()
    const WEEK = 7 * 86400000
    const flat = (time: number) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 0 })
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1W', candles: [flat(now - 2 * WEEK), flat(now - WEEK), flat(now)] },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    })
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByText('XLM Price')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show 1W interval' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('bar')).toBeTruthy()
  })

  it('handles an invalid persisted interval and empty candle data', () => {
    sessionStorage.setItem('priceCandlestickInterval', '4H')
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1D', candles: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    })
    render(<PriceCandlestick asset="XLM" />)
    expect(screen.getByText(/No price data available for XLM \/ 1D/)).toBeTruthy()
    expect(sessionStorage.getItem('priceCandlestickInterval')).toBe('1D')
  })

  it('reports multiple gaps and a single trailing stale interval', () => {
    sessionStorage.setItem('priceCandlestickInterval', '1H')
    const base = new Date()
    base.setUTCMinutes(0, 0, 0)
    const t = base.getTime()
    const HOUR = 3600000
    const mk = (h: number) => ({
      time: t - h * HOUR,
      open: 1,
      high: 1.2,
      low: 0.8,
      close: 1.1,
      volume: 100,
    })
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1H', candles: [mk(11), mk(9), mk(7), mk(2)] },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    })
    render(<PriceCandlestick asset="XLM" />)
    const gaps = screen.getByTestId('candlestick-gaps')
    expect(gaps.textContent).toMatch(/across 3 gaps/)
    const stale = screen.getByTestId('candlestick-stale')
    expect(stale.getAttribute('data-trailing-missing')).toBe('1')
    expect(stale.textContent).toMatch(/1 interval behind/)
  })
})
