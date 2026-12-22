import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  detect: vi.fn(),
  trackEvent: vi.fn(),
  addBreadcrumb: vi.fn(),
  adapter: {
    name: 'Hana',
    type: 'hana',
    isAvailable: () => true,
    connect: vi.fn(),
    isConnected: vi.fn(),
    disconnect: vi.fn(),
    signTransaction: vi.fn(),
    switchNetwork: vi.fn(),
  },
}))

vi.mock('../utils/walletAdapters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/walletAdapters')>()),
  getAdapter: () => mocks.adapter,
}))
vi.mock('../utils/networkDetection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/networkDetection')>()),
  detectWalletNetwork: mocks.detect,
}))
vi.mock('../analytics', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('../observability', () => ({ Sentry: { addBreadcrumb: mocks.addBreadcrumb } }))

import { NetworkMismatchBanner } from './NetworkMismatchBanner'
import { WalletError } from '../utils/walletAdapters'
import { loadNetworkSwitchRecord, saveNetworkSwitchRecord } from '../utils/networkSwitchRecovery'
import { NETWORK_SWITCH_EVENT } from '../utils/networkSwitchTelemetry'

const PUBLIC_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H'
const REF = /^nsw-[0-9a-z]{4}…[0-9a-z]{4}$/

function events() {
  return mocks.trackEvent.mock.calls.filter(([name]) => name === NETWORK_SWITCH_EVENT).map(([, data]) => data)
}

function renderBanner(onDismiss?: () => void) {
  return render(
    <NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" onDismiss={onDismiss} />,
  )
}

beforeEach(() => {
  sessionStorage.clear()
  mocks.detect.mockReset()
  mocks.adapter.switchNetwork.mockReset()
  mocks.trackEvent.mockReset()
  mocks.addBreadcrumb.mockReset()
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

describe('NetworkMismatchBanner — switch reference and outcome reporting', () => {
  it('shows a pending outcome with a redacted reference while the wallet has not answered', async () => {
    mocks.adapter.switchNetwork.mockReturnValue(new Promise(() => {}))
    renderBanner()

    await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

    const line = await screen.findByTestId('network-switch-reference')
    expect(line).toHaveAttribute('data-phase', 'pending')
    expect(line).toHaveTextContent(/Pending: waiting for your wallet to respond/)
    const ref = line.querySelector('code')!.textContent!
    expect(ref).toMatch(REF)
    expect(screen.getByTestId('network-switch-outcome')).toHaveTextContent(`Reference ${ref}`)
    expect(events()).toEqual([expect.objectContaining({ ref, outcome: 'pending', phase: 'pending', from: 'testnet', to: 'mainnet' })])
  })

  it('reports a rejected switch with the same reference and no wallet data', async () => {
    mocks.adapter.switchNetwork.mockRejectedValue(
      new WalletError(`User rejected the request for ${PUBLIC_KEY}`, 'USER_DECLINED', 'hana'),
    )
    mocks.detect.mockResolvedValue('testnet')
    renderBanner()

    await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

    const line = await screen.findByTestId('network-switch-reference')
    await waitFor(() => expect(line).toHaveAttribute('data-phase', 'not_committed'))
    expect(line).toHaveTextContent(/Not committed: the wallet did not switch networks\. Reference: nsw-/)
    expect(line.textContent).not.toContain(PUBLIC_KEY)

    const [pending, rejected] = events()
    expect(rejected).toEqual({
      ref: pending.ref,
      outcome: 'rejected',
      phase: 'not_committed',
      to: 'mainnet',
      from: 'testnet',
      observed: 'testnet',
      walletType: 'hana',
      reason: 'user-rejected',
    })
    expect(line.querySelector('code')!.textContent).toBe(pending.ref)
    // The full attempt id stays in session storage only; telemetry gets the redacted form.
    expect(loadNetworkSwitchRecord()!.attemptId).not.toBe(pending.ref)
    const emitted = JSON.stringify([mocks.trackEvent.mock.calls, mocks.addBreadcrumb.mock.calls])
    expect(emitted).not.toMatch(/\bG[A-Z2-7]{55}\b/)
    expect(emitted).not.toContain(loadNetworkSwitchRecord()!.attemptId)
    expect(mocks.addBreadcrumb).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'wallet.network', level: 'warning', message: 'network switch not_committed (rejected)' }),
    )
  })

  it('reports a failed request separately from a user rejection', async () => {
    mocks.adapter.switchNetwork.mockRejectedValue(new Error(`Extension crashed for ${PUBLIC_KEY}`))
    mocks.detect.mockResolvedValue('testnet')
    renderBanner()

    await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

    await waitFor(() => expect(events()).toHaveLength(2))
    expect(events()[1]).toMatchObject({ outcome: 'rejected', reason: 'request-failed' })
    expect(JSON.stringify(mocks.trackEvent.mock.calls)).not.toContain(PUBLIC_KEY)
  })

  it('shows a committed outcome with its reference once the wallet is on the target network', async () => {
    mocks.adapter.switchNetwork.mockResolvedValue(undefined)
    mocks.detect.mockResolvedValue('mainnet')
    renderBanner()

    await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

    const line = await screen.findByTestId('network-switch-reference')
    await waitFor(() => expect(line).toHaveAttribute('data-phase', 'committed'))
    expect(line).toHaveAttribute('role', 'status')
    expect(line).toHaveTextContent(/Committed: your wallet is now on Mainnet \(Public\)\. Reference: nsw-/)
    expect(screen.queryByText('Wallet network mismatch')).not.toBeInTheDocument()
    expect(events().map((e) => e.phase)).toEqual(['pending', 'committed'])
  })

  it('reports the outcome of a switch interrupted by a reload as recovered', async () => {
    const now = Date.now()
    saveNetworkSwitchRecord({
      attemptId: '0b9d7f2e-1c44-4a8e-9f13-7a2c5d6e8f90',
      walletType: 'hana',
      targetNetwork: 'mainnet',
      fromNetwork: 'testnet',
      observedNetwork: 'testnet',
      outcome: 'pending',
      startedAt: now,
      updatedAt: now,
    })
    mocks.detect.mockResolvedValue('testnet')
    renderBanner()

    await waitFor(() => expect(events()).toHaveLength(1))
    expect(events()[0]).toMatchObject({ ref: 'nsw-0b9d…8f90', outcome: 'rejected', recovered: 'true', reason: 'network-unchanged' })
    expect(await screen.findByTestId('network-switch-reference')).toHaveTextContent('Reference: nsw-0b9d…8f90')
  })
})
