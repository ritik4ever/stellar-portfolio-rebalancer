import React, { cloneElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '../config/api'
import { candlestickKeys } from '../hooks/queries/usePriceCandlestickQuery'
import PriceCandlestick from './PriceCandlestick'

vi.mock('../context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('../hooks/queries/useHistoryQuery', () => ({
    useRebalanceHistory: () => ({ data: { history: [] } }),
}))
// Keep the actual Recharts axes, bars and custom SVG shapes. Only replace the
// browser's responsive measurement, which jsdom does not provide.
vi.mock('recharts', async (importOriginal) => ({
    ...await importOriginal<typeof import('recharts')>(),
    ResponsiveContainer: ({ children }: { children: React.ReactElement<any> }) =>
        cloneElement(children, { width: 800, height: 280 }),
}))

const hour = 60 * 60 * 1000
const start = Date.UTC(2026, 0, 5)
const candle = (time: number, close = 2) => ({
    time: time / 1000, open: 1, high: 3, low: 0.5, close, volume: 10,
})
const hourly = {
    asset: 'XLM', interval: '1H',
    candles: [0, 1, 3].map(offset => candle(start + offset * hour + hour / 4)),
}

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
}

let client: QueryClient
beforeEach(() => {
    sessionStorage.clear()
    sessionStorage.setItem('priceCandlestickInterval', '1H')
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(() => {
    cleanup()
    client.clear()
    vi.restoreAllMocks()
})

function renderChart() {
    return render(
        <QueryClientProvider client={client}>
            <PriceCandlestick asset="XLM" />
        </QueryClientProvider>
    )
}

describe('candlestick interval gaps and delayed batches', () => {
    it('leaves a visible hour gap in the real SVG and shows the source timestamp', async () => {
        const get = vi.spyOn(api, 'get').mockResolvedValue(hourly)
        const { container } = renderChart()

        await waitFor(() => {
            expect(container.querySelectorAll('.recharts-bar-rectangle line')).toHaveLength(3)
        })
        const positions = Array.from(container.querySelectorAll('.recharts-bar-rectangle line'))
            .map(wick => Number(wick.getAttribute('x1')))
        const oneHourWidth = positions[1] - positions[0]
        expect(oneHourWidth).toBeGreaterThan(0)
        expect(positions[2] - positions[1]).toBeCloseTo(2 * oneHourWidth)
        expect(screen.getByRole('img', { name: /1H interval, 3 candles/ })).toBeVisible()
        const source = screen.getByText('Latest source candle:').querySelector('time')
        expect(source).toHaveAttribute('dateTime', new Date(start + 3.25 * hour).toISOString())
        expect(source).toBeVisible()
        expect(get).toHaveBeenCalledWith(expect.any(String), { interval: '1h' })
    })

    it('does not relabel an old batch or its timestamp after an interval switch', async () => {
        const oldBatch = deferred<typeof hourly>()
        const dailyBatch = deferred<typeof hourly>()
        const get = vi.spyOn(api, 'get')
            .mockResolvedValueOnce(hourly)
            .mockImplementation((_url, params) =>
                params?.interval === '1h' ? oldBatch.promise : dailyBatch.promise)
        const { container } = renderChart()
        await screen.findByRole('img', { name: /1H interval, 3 candles/ })

        let oldRefresh!: Promise<void>
        act(() => {
            oldRefresh = client.invalidateQueries({ queryKey: candlestickKeys.chart('XLM', '1H') })
        })
        await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
        fireEvent.click(screen.getByRole('button', { name: 'Show 1D interval' }))
        await waitFor(() => expect(get).toHaveBeenCalledTimes(3))
        expect(screen.getByLabelText('Loading candlestick chart')).toBeVisible()
        expect(container.querySelector('time')).toBeNull()

        await act(async () => {
            oldBatch.resolve({ ...hourly, candles: [candle(start - hour, 99)] })
            await oldRefresh
        })
        expect(screen.getByLabelText('Loading candlestick chart')).toBeVisible()
        expect(container.querySelector('time')).toBeNull()

        const dailySource = start + 48 * hour + hour / 2
        await act(async () => {
            dailyBatch.resolve({ ...hourly, interval: '1D', candles: [candle(dailySource, 2.5)] })
            await dailyBatch.promise
        })
        await screen.findByRole('img', { name: /1D interval, 1 candles/ })
        await waitFor(() => expect(container.querySelector('time'))
            .toHaveAttribute('dateTime', new Date(dailySource).toISOString()))
        expect(screen.queryByText('$99.0000')).not.toBeInTheDocument()
    })
})
