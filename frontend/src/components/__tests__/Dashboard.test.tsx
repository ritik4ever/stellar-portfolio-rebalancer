import React from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

// Mock the hooks used by Dashboard to control returned data
vi.mock('../../hooks/queries/usePortfolioQuery', () => ({
  useUserPortfolios: (publicKey: string | null) => ({ data: [], isLoading: false, isError: false, error: null }),
  usePortfolioDetails: () => ({ data: null, isLoading: false, isError: false, error: null }),
  useRebalanceEstimate: () => ({ data: null }),
  usePortfolioCostSummary: () => ({ data: null, isLoading: false, isError: false, error: null }),
  isUnavailablePortfolio: () => false,
  portfolioKeys: { all: ['portfolios'] }
}))

vi.mock('../../hooks/queries/usePricesQuery', () => ({
  usePrices: () => ({ data: null, isLoading: false, isError: false }),
  priceKeys: { all: ['prices'] },
  formatPriceFeedSummary: () => 'No price data'
}))

vi.mock('../../hooks/mutations/usePortfolioMutations', () => ({
  useExecuteRebalanceMutation: () => ({ mutateAsync: async () => ({}) })
}))

vi.mock('../../context/RealtimeConnectionContext', () => ({
  useRealtimeConnection: () => ({ state: 'connected', reconnectInfo: null, statusDetail: null })
}))

import Dashboard from '../Dashboard'

describe('Dashboard empty state', () => {
  it('shows no-portfolios empty state for connected user with no portfolios', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Dashboard onNavigate={() => {}} publicKey={'GABC1234'} />
      </QueryClientProvider>,
    )
    expect(screen.getByText(/No portfolios yet/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Create Portfolio/i })).toBeTruthy()
  })
})
