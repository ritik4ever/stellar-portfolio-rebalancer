import React from 'react'
import { describe, expect, it, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '../config/api'
import CorrelationHeatmap, { correlationColor } from './CorrelationHeatmap'

const assets = ['XLM', 'BTC', 'ETH']

const matrices = {
  '7D': [
    [1, -0.25, 0.4],
    [-0.25, 1, 0.75],
    [0.4, 0.75, 1],
  ],
  '30D': [
    [1, -0.5, 0],
    [-0.5, 1, 0.8],
    [0, 0.8, 1],
  ],
  '90D': [
    [1, -0.9, 0.2],
    [-0.9, 1, 0.3],
    [0.2, 0.3, 1],
  ],
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})

function Wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(QueryClientProvider, { client: queryClient }, children)
}

afterEach(cleanup)

describe('CorrelationHeatmap', () => {
  it('renders diagonal cells as 1.0', () => {
    render(<CorrelationHeatmap assets={assets} correlations={matrices} />, { wrapper: Wrapper })

    expect(screen.getByTestId('correlation-cell-0-0')).toHaveTextContent('1.0')
    expect(screen.getByTestId('correlation-cell-1-1')).toHaveTextContent('1.0')
    expect(screen.getByTestId('correlation-cell-2-2')).toHaveTextContent('1.0')
  })

  it('uses red, white, and green color anchors', () => {
    expect(correlationColor(-1)).toBe('rgb(255, 0, 0)')
    expect(correlationColor(0)).toBe('rgb(255, 255, 255)')
    expect(correlationColor(1)).toBe('rgb(0, 255, 0)')
  })

  it('shows exact coefficient and pair names in the tooltip', async () => {
    render(<CorrelationHeatmap assets={assets} correlations={matrices} />, { wrapper: Wrapper })

    fireEvent.mouseEnter(screen.getByTestId('correlation-cell-0-1'))

    expect(await screen.findByRole('tooltip')).toHaveTextContent('XLM / BTC: -0.50')
  })

  it('switches matrices when the time range changes', () => {
    render(<CorrelationHeatmap assets={assets} correlations={matrices} />, { wrapper: Wrapper })

    expect(screen.getByTestId('correlation-cell-0-1')).toHaveTextContent('-0.50')

    fireEvent.click(screen.getByRole('button', { name: '7D' }))
    expect(screen.getByTestId('correlation-cell-0-1')).toHaveTextContent('-0.25')

    fireEvent.click(screen.getByRole('button', { name: '90D' }))
    expect(screen.getByTestId('correlation-cell-0-1')).toHaveTextContent('-0.90')
  })

  it('renders no more than a 10 by 10 matrix', () => {
    const manyAssets = Array.from({ length: 12 }, (_, index) => `A${index + 1}`)
    const matrix = manyAssets.map((_, rowIndex) =>
      manyAssets.map((__, columnIndex) => (rowIndex === columnIndex ? 1 : 0.1)),
    )

    render(<CorrelationHeatmap assets={manyAssets} correlations={{ '30D': matrix }} />, { wrapper: Wrapper })

    expect(screen.getAllByRole('gridcell')).toHaveLength(100)
    expect(screen.queryByText('A11')).not.toBeInTheDocument()
  })

  it('opens a drill-down modal when a cell is clicked with correct asset pair context', async () => {
    render(<CorrelationHeatmap assets={assets} correlations={matrices} />, { wrapper: Wrapper })

    fireEvent.click(screen.getByTestId('correlation-cell-0-1'))

    expect(screen.getByText(/correlation detail/i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /correlation detail/i })).toBeInTheDocument()
  })

  it('surfaces visible candle gap state and source timestamp consistently in the detail modal', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const today = Date.UTC(2026, 11, 20, 0, 0)
    const mk = (daysAgo: number, close: number) => ({
      time: today - daysAgo * DAY,
      open: close,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 100,
    })

    // XLM has a 1-day gap (missing daysAgo=3); BTC is contiguous
    const xlmCandles = [7, 6, 5, 4, 2, 1, 0].map((d, i) => mk(d, 1 + i * 0.05))
    const btcCandles = [6, 5, 4, 3, 2, 1, 0].map((d, i) => mk(d, 100 + i * 2))

    vi.spyOn(api, 'get').mockImplementation((endpoint: string) => {
      if (endpoint.includes('/XLM/')) {
        return Promise.resolve({ asset: 'XLM', interval: '1d', candles: xlmCandles }) as any
      }
      return Promise.resolve({ asset: 'BTC', interval: '1d', candles: btcCandles }) as any
    })

    const freshClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={freshClient}>
        <CorrelationHeatmap assets={assets} correlations={matrices} />
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByTestId('correlation-cell-0-1'))

    await waitFor(() => {
      expect(screen.getByTestId('correlation-candle-gaps')).toBeInTheDocument()
    })

    expect(screen.getByTestId('correlation-candle-gaps').getAttribute('data-missing')).toBe('1')
    expect(screen.getByTestId('correlation-candle-gaps').textContent).toMatch(/1 1D candle missing/)
    expect(screen.getByTestId('correlation-candle-gaps').textContent).toMatch(/not interpolated/)
    expect(screen.getByTestId('correlation-candle-source').textContent).toMatch(/Latest 1D candle:/)

    vi.restoreAllMocks()
  })
})
