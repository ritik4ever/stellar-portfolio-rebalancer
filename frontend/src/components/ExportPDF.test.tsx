import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import ExportPDF from './ExportPDF'

const historyState = vi.hoisted(() => ({ value: { data: undefined as any } }))

vi.mock('../hooks/queries/useHistoryQuery', () => ({
  useRebalanceHistory: () => historyState.value,
}))

const baseProps = {
  portfolioData: null as any,
  allocationData: [] as any[],
  prices: {} as Record<string, any>,
  performanceData: [] as any[],
  publicKey: null as string | null,
}

function getIframe() {
  return document.querySelector('iframe') as HTMLIFrameElement
}

function setIframeWindow() {
  const iframe = getIframe()
  const win = iframe.contentWindow as any
  const print = vi.fn()
  win.print = print
  win.focus = vi.fn()
  return { iframe, win, print }
}

async function startExport(overrides: Record<string, any> = {}, printOverride?: () => void) {
  const props = { ...baseProps, ...overrides }
  render(<ExportPDF {...props} />)
  fireEvent.click(screen.getByRole('button', { name: /Export portfolio as PDF report/i }))
  const { iframe, win, print } = setIframeWindow()
  if (printOverride) win.print = vi.fn(printOverride)
  const doc = iframe.contentDocument ?? win.document
  const html = doc.documentElement.innerHTML
  return { html, iframe, win, print, props }
}

async function finishExport(win: any) {
  await act(async () => {
    win.dispatchEvent(new Event('afterprint'))
    await vi.advanceTimersByTimeAsync(1)
  })
}

describe('ExportPDF', () => {
  beforeEach(() => {
    cleanup()
    historyState.value = { data: undefined }
    vi.useFakeTimers()
    vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    document.querySelectorAll('iframe').forEach((el) => el.remove())
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('disables export when there is no portfolio data', () => {
    render(<ExportPDF {...baseProps} />)
    const button = screen.getByRole('button', { name: /Export portfolio as PDF report/i })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(getIframe()).toBeNull()
  })

  it('handles a portfolio record with undefined total value', async () => {
    const { html, win } = await startExport({
      portfolioData: { id: 'demo', totalValue: undefined, dayChange: undefined, lastRebalance: undefined },
      publicKey: null,
    })
    expect(html).toContain('$0.00')
    await vi.advanceTimersByTimeAsync(300)
    await finishExport(win)
  })

  it('exports a demo report with empty allocation, empty performance and demo history', async () => {
    const { html, win, print } = await startExport({
      portfolioData: { id: 'demo', totalValue: 500 },
      publicKey: null,
    })

    expect(html).toContain('Portfolio Report')
    expect(html).toContain('Demo Mode')
    expect(html).toContain('No data')
    expect(html).toContain('No allocation data')
    expect(html).toContain('Demo data')
    expect(html).toContain('Threshold exceeded')

    await vi.advanceTimersByTimeAsync(300)
    expect(print).toHaveBeenCalled()
    await finishExport(win)
    expect(getIframe()).toBeNull()
  })

  it('exports a live report with allocations, prices, performance and varied history', async () => {
    const history = Array.from({ length: 21 }, (_, i) => {
      const statuses = ['completed', 'failed', 'pending'] as const
      const status = statuses[i % 3]
      return {
        id: `ev-${i}`,
        timestamp: i === 0 || i === 20 ? 'not-a-date' : new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
        trigger: i % 2 === 0 ? 'Scheduled rebalance' : `Trigger ${i}`,
        trades: i % 2 === 0 ? 3 : 1,
        gasUsed: `${i}.0001 XLM`,
        status,
        details:
          i === 19
            ? undefined
            : i % 4 === 0
              ? { fromAsset: 'XLM', amount: 0, gasFeeXlm: 0.01, totalSlippageBps: 25 }
              : i % 4 === 1
                ? { toAsset: 'USDC', amount: 250, gasFeeXlm: 0.02 }
                : i % 4 === 2
                  ? { amount: 50 }
                  : {},
      }
    })
    historyState.value = { data: { history } }

    const { html, win, print } = await startExport({
      portfolioData: {
        id: 'portfolio-1',
        totalValue: 2_500_000,
        dayChange: -5.25,
        lastRebalance: '2 hours ago',
      },
      publicKey: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      allocationData: [
        { name: 'XLM', value: 60, amount: 1_500_000, color: '#22c55e' },
        { name: 'BTC', value: 30, amount: 750_000, color: '#f59e0b' },
        { name: 'ETH', value: 10, amount: 250_000, color: '#3b82f6' },
      ],
      prices: {
        XLM: { price: 0.123456, change: -2.5 },
        BTC: { price: 50000, change: 3.1 },
        ETH: { price: 12.5 },
      },
      performanceData: [
        { date: 'Jan 1', value: 3000000 },
        { date: 'Jan 2', value: 2200000 },
      ],
    })

    expect(html).toContain('GABCDE')
    expect(html).toContain('$2.50M')
    expect(html).toContain('showing most recent 20 of 21')
    expect(html).toContain('not-a-date')
    expect(html).toContain('Unknown')
    expect(html).toContain('2.50%')
    expect(html).toContain('0.25%')

    await vi.advanceTimersByTimeAsync(300)
    expect(print).toHaveBeenCalled()
    await finishExport(win)
  })

  it('covers small totals, zero/equal performance values and non-completed history', async () => {
    historyState.value = {
      data: {
        history: [
          { id: 'f1', timestamp: new Date().toISOString(), trigger: 'Failed', trades: 2, gasUsed: '0.1 XLM', status: 'failed' },
          { id: 'p1', timestamp: new Date().toISOString(), trigger: 'Pending', trades: 1, gasUsed: '0.2 XLM', status: 'pending' },
        ],
      },
    }
    const { html, win } = await startExport({
      portfolioData: { id: 'portfolio-2', totalValue: 5000, dayChange: 2.1, lastRebalance: '1 day ago' },
      publicKey: 'GXYZ1234567890ABCDEFGHIJ',
      allocationData: [{ name: 'USDC', value: 100, amount: 5000, color: '#000' }],
      prices: { USDC: { price: 1, change: 0 } },
      performanceData: [
        { date: 'Jan 1', value: 0 },
        { date: 'Jan 2', value: 0 },
      ],
    })

    expect(html).toContain('$5.00K')
    expect(html).toContain('No completed rebalances')
    expect(html).toContain('+2.10%')
    await vi.advanceTimersByTimeAsync(300)
    await finishExport(win)
  })

  it('handles zero allocation total and zero range performance data', async () => {
    historyState.value = { data: { history: [] } }
    const { html, win } = await startExport({
      portfolioData: { id: 'demo', totalValue: 0, dayChange: 0 },
      allocationData: [
        { name: 'XLM', value: 0, amount: 0, color: '#22c55e' },
        { name: 'BTC', value: 0, amount: 0, color: '#f59e0b' },
      ],
      prices: {},
      performanceData: [
        { date: 'Jan 1', value: 100 },
        { date: 'Jan 2', value: 100 },
      ],
    })

    expect(html).toContain('Portfolio Report')
    await vi.advanceTimersByTimeAsync(300)
    await finishExport(win)
  })

  it('shows generating state while export is in progress', async () => {
    const { win } = await startExport({
      portfolioData: { id: 'demo', totalValue: 100 },
      publicKey: null,
    })

    const button = screen.getByRole('button', { name: /Generating PDF report/i })
    expect(button).toBeDisabled()
    expect(button.textContent).toContain('Generating')

    await vi.advanceTimersByTimeAsync(300)
    await finishExport(win)
    expect(screen.getByRole('button', { name: /Export portfolio as PDF report/i })).not.toBeDisabled()
  })

  it('alerts when printing fails with an Error', async () => {
    const { win } = await startExport(
      { portfolioData: { id: 'demo', totalValue: 100 }, publicKey: null },
      () => {
        throw new Error('print failed')
      },
    )

    await vi.advanceTimersByTimeAsync(300)
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('print failed'))
    await finishExport(win)
  })

  it('alerts with a fallback message when printing rejects with a non-Error', async () => {
    const { win } = await startExport(
      { portfolioData: { id: 'demo', totalValue: 100 }, publicKey: null },
      () => {
        throw 'blocked'
      },
    )

    await vi.advanceTimersByTimeAsync(300)
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('PDF export failed.'))
    await finishExport(win)
  })

  it('cleans up the iframe via the safety timeout when already removed', async () => {
    const { win } = await startExport({
      portfolioData: { id: 'demo', totalValue: 100 },
      publicKey: null,
    })

    await vi.advanceTimersByTimeAsync(300)
    getIframe().remove()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(getIframe()).toBeNull()
    win.dispatchEvent(new Event('afterprint'))
  })
})
