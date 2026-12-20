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

  it('marks the active interval batch as committed with a redacted reference', () => {
    mocks.usePriceCandlestick.mockReturnValue({
      data: {
        asset: 'XLM',
        interval: '1D',
        candles: CANDLES_1D,
        requestId: 'req_committed_batch_123456',
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isPlaceholderData: false,
      refetch: vi.fn(),
    })

    render(<PriceCandlestick asset="XLM" />)

    const outcome = screen.getByTestId('candlestick-batch-outcome')
    expect(outcome.getAttribute('data-outcome')).toBe('committed')
    expect(screen.getByText('Committed')).toBeTruthy()
    expect(screen.getByText(/1D price batch committed/)).toBeTruthy()

    const refEl = screen.getByTestId('candlestick-batch-ref')
    expect(refEl.textContent).toBe('ref:req_…3456')
    expect(refEl.textContent).not.toContain('committed_batch')
  })

  it('surfaces a pending outcome and redacted reference for an older price batch after range switch', () => {
    render(<PriceCandlestick asset="XLM" />)

    // Simulate switching from 1D to 1W while React Query holds the older 1D placeholder batch
    mocks.usePriceCandlestick.mockReturnValue({
      data: {
        asset: 'XLM',
        interval: '1D',
        candles: CANDLES_1D,
        requestId: 'req_older_batch_9876543210',
      },
      isLoading: false,
      isError: false,
      isFetching: true,
      isPlaceholderData: true,
      refetch: vi.fn(),
    })

    fireEvent.click(screen.getByText('1W'))

    const outcome = screen.getByTestId('candlestick-batch-outcome')
    expect(outcome.getAttribute('data-outcome')).toBe('pending')
    expect(screen.getByText('Pending')).toBeTruthy()
    expect(screen.getByText(/Showing older 1D price batch while 1W loads/)).toBeTruthy()

    const refEl = screen.getByTestId('candlestick-batch-ref')
    expect(refEl.textContent).toBe('ref:req_…3210')
    expect(refEl.textContent).not.toContain('older_batch')
  })

  it('surfaces detected interval gaps in the batch outcome summary', () => {
    const gappedCandles = [
      { time: Date.UTC(2026, 0, 1, 0, 0), open: 0.1, high: 0.12, low: 0.09, close: 0.11, volume: 1000 },
      { time: Date.UTC(2026, 0, 3, 0, 0), open: 0.11, high: 0.13, low: 0.1, close: 0.12, volume: 1200 },
    ]
    mocks.usePriceCandlestick.mockReturnValue({
      data: { asset: 'XLM', interval: '1D', candles: gappedCandles },
      isLoading: false,
      isError: false,
      isFetching: false,
      isPlaceholderData: false,
      refetch: vi.fn(),
    })

    render(<PriceCandlestick asset="XLM" />)

    expect(screen.getByText(/1 interval gap/)).toBeTruthy()
  })
})
