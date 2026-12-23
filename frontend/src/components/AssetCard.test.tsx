import { render, screen, cleanup } from '@testing-library/react'
import { describe, it, expect, afterEach } from 'vitest'
import AssetCard from './AssetCard'

const mockAsset = {
    name: 'Bitcoin',
    value: 50,
    amount: 50000,
    color: '#F7931A'
}

describe('AssetCard', () => {
    afterEach(() => {
        cleanup()
    })

    describe('Price formatting', () => {
        it('renders skeleton while loading', () => {
            render(<AssetCard isLoading={true} />)
            expect(screen.getByTestId('asset-card-skeleton')).toBeInTheDocument()
        })

        it('formats $0.00 correctly', () => {
            render(<AssetCard asset={mockAsset} price={{ price: 0, change: 5 }} />)
            expect(screen.getByTestId('price-value')).toHaveTextContent('$0.00')
        })

        it('formats $1,234.56 correctly', () => {
            render(<AssetCard asset={mockAsset} price={{ price: 1234.56, change: 5 }} />)
            expect(screen.getByTestId('price-value')).toHaveTextContent('$1,234.56')
        })

        it('formats $0.001 to $0.00 correctly', () => {
            render(<AssetCard asset={mockAsset} price={{ price: 0.001, change: 5 }} />)
            expect(screen.getByTestId('price-value')).toHaveTextContent('$0.00')
        })
    })

    describe('Drift indicator', () => {
        it('shows green for positive drift', () => {
            const { container } = render(<AssetCard asset={mockAsset} price={{ price: 100, change: 5.25 }} />)
            const driftContainer = container.querySelector('.text-green-500')
            expect(driftContainer).toBeInTheDocument()
            expect(screen.getByTestId('trend-up')).toBeInTheDocument()
            expect(screen.getByTestId('drift-value')).toHaveTextContent('+5.25%')
        })

        it('shows red for negative drift', () => {
            const { container } = render(<AssetCard asset={mockAsset} price={{ price: 100, change: -3.14 }} />)
            const driftContainer = container.querySelector('.text-red-500')
            expect(driftContainer).toBeInTheDocument()
            expect(screen.getByTestId('trend-down')).toBeInTheDocument()
            expect(screen.getByTestId('drift-value')).toHaveTextContent('-3.14%')
        })

        it('shows neutral state for 0% drift', () => {
            const { container } = render(<AssetCard asset={mockAsset} price={{ price: 100, change: 0 }} />)
            const driftContainer = container.querySelector('.text-gray-500')
            expect(driftContainer).toBeInTheDocument()
            expect(screen.getByTestId('trend-neutral')).toBeInTheDocument()
            expect(screen.getByTestId('drift-value')).toHaveTextContent('0.00%')
        })
    })

    describe('Null/undefined price behavior', () => {
        it('gracefully renders a fallback text when price is null', () => {
            render(<AssetCard asset={mockAsset} price={{ price: null, change: null }} />)
            expect(screen.getByTestId('price-value')).toHaveTextContent('N/A')
            expect(screen.getByTestId('drift-value')).toHaveTextContent('N/A')
        })

        it('gracefully renders a fallback text when price object is undefined', () => {
            render(<AssetCard asset={mockAsset} price={undefined} />)
            expect(screen.getByTestId('price-value')).toHaveTextContent('N/A')
            expect(screen.getByTestId('drift-value')).toHaveTextContent('N/A')
        })
    })

    describe('Partial fallback and source labels', () => {
        it('shows fallback source label when price source is fallback', () => {
            render(<AssetCard asset={mockAsset} price={{ price: 0.5, change: -1, source: 'fallback_browser' }} />)
            expect(screen.getByText('Fallback price')).toBeTruthy()
            expect(screen.getByTestId('price-value')).toHaveTextContent('$0.50')
        })

        it('shows cached price label when price is served from cache', () => {
            render(<AssetCard asset={mockAsset} price={{ price: 0.5, change: -1, source: 'coingecko_browser', servedFromCache: true }} />)
            expect(screen.getByText('Cached price')).toBeTruthy()
        })
    })
    describe('Asset metadata and quote source variants', () => {
        it('renders issuer domain and native badge without a quote caption', () => {
            render(
                <AssetCard
                    asset={{ ...mockAsset, issuer: 'GABC1234567890', domain: 'example.org', type: 'native' }}
                    price={{ price: 100, change: 0, source: 'reflector', quoteAgeSeconds: Number.NaN }}
                />,
            )
            expect(screen.getByText('example.org')).toBeInTheDocument()
            expect(screen.getByText('Server quote')).toBeInTheDocument()
        })

        it('renders shortened issuer without a domain and browser/custom source labels', () => {
            const { rerender } = render(
                <AssetCard
                    asset={{ ...mockAsset, issuer: 'GABC1234567890' }}
                    price={{ price: 50, change: 0, source: 'coingecko_browser', quoteAgeSeconds: 65 }}
                />,
            )
            expect(screen.getByText(/GABC…7890/)).toBeInTheDocument()
            expect(screen.getByText('Browser quote')).toBeInTheDocument()
            expect(screen.getByText('Updated 65s ago')).toBeInTheDocument()

            rerender(
                <AssetCard
                    asset={{ ...mockAsset, type: 'credit_alphanum4' }}
                    price={{ price: 75, change: 0, source: 'custom_source' }}
                />,
            )
            expect(screen.getByText('custom source')).toBeInTheDocument()

            rerender(
                <AssetCard
                    asset={{ ...mockAsset }}
                    price={{ price: 80, change: 0 }}
                />,
            )
            expect(screen.getByText('Live quote')).toBeInTheDocument()
        })

        it('renders nothing when asset is missing', () => {
            const { container } = render(<AssetCard price={{ price: 1, change: 0 }} />)
            expect(container).toBeEmptyDOMElement()
        })
    })

})
