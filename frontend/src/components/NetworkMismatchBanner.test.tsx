import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NetworkMismatchBanner } from './NetworkMismatchBanner'
import { detectWalletNetwork } from '../utils/networkDetection'
import {
  NETWORK_SWITCH_STORAGE_KEY,
  getNetworkExecutionGuard,
  loadNetworkSwitchRecord,
  saveNetworkSwitchRecord,
} from '../utils/networkSwitchRecovery'

// vi.mock must be at module top level (vitest hoists it); per-test behaviour is
// configured through the mocked functions below.
vi.mock('../utils/walletAdapters', async () => {
  const actual = await vi.importActual<typeof import('../utils/walletAdapters')>('../utils/walletAdapters')
  return {
    ...actual,
    getAdapter: vi.fn(() => mockSwitchAdapter),
  }
})

vi.mock('../utils/networkDetection', async () => {
  const actual = await vi.importActual<typeof import('../utils/networkDetection')>('../utils/networkDetection')
  return {
    ...actual,
    detectWalletNetwork: vi.fn(),
  }
})

const detectMock = vi.mocked(detectWalletNetwork)

beforeEach(() => {
  sessionStorage.clear()
  detectMock.mockReset()
  detectMock.mockResolvedValue('testnet')
  mockSwitchAdapter.switchNetwork.mockReset()
  mockSwitchAdapter.switchNetwork.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.useRealTimers()
})

const mockSwitchAdapter = vi.hoisted(() => ({
  name: 'Hana',
  type: 'hana',
  isAvailable: vi.fn(() => true),
  connect: vi.fn(),
  isConnected: vi.fn(),
  disconnect: vi.fn(),
  signTransaction: vi.fn(),
  switchNetwork: vi.fn().mockResolvedValue(undefined),
}))

describe('NetworkMismatchBanner', () => {
  it('renders mismatch warning with network labels', () => {
    render(
      <NetworkMismatchBanner
        configuredNetwork="mainnet"
        walletNetwork="testnet"
      />
    )

    expect(screen.getAllByText('Wallet network mismatch')[0]).toBeInTheDocument()
    expect(screen.getAllByText(/Testnet/)[0]).toBeInTheDocument()
    expect(screen.getAllByText(/Mainnet \(Public\)/)[0]).toBeInTheDocument()
  })

  it('renders with unknown wallet network', () => {
    render(
      <NetworkMismatchBanner
        configuredNetwork="testnet"
        walletNetwork={null}
      />
    )

    expect(screen.getAllByText('Wallet network mismatch')[0]).toBeInTheDocument()
  })

  it('calls onDismiss when dismiss button clicked', async () => {
    const onDismiss = vi.fn()
    render(
      <NetworkMismatchBanner
        configuredNetwork="testnet"
        walletNetwork="mainnet"
        onDismiss={onDismiss}
      />
    )

    const [dismissButton] = screen.getAllByLabelText('Dismiss network mismatch warning')
    await userEvent.click(dismissButton)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('includes link to troubleshooting guide', () => {
    render(
      <NetworkMismatchBanner
        configuredNetwork="testnet"
        walletNetwork="mainnet"
      />
    )

    const [link] = screen.getAllByText('Wallet troubleshooting guide')
    expect(link).toBeInTheDocument()
    expect(link.getAttribute('href')).toContain('WALLET_TROUBLESHOOTING.md')
  })

  it('shows manual instructions for wallets without programmatic switch support', () => {
    render(
      <NetworkMismatchBanner
        configuredNetwork="mainnet"
        walletNetwork="testnet"
      />
    )

    const instructions = screen.getAllByText(/Switch your wallet to Mainnet/i)
    expect(instructions.length).toBeGreaterThanOrEqual(1)
  })

  it('shows switch network button for wallets that support programmatic switch', async () => {

    render(
      <NetworkMismatchBanner
        configuredNetwork="testnet"
        walletNetwork="mainnet"
        walletType="hana"
      />
    )

    expect(screen.getByText(/Switch to testnet/i)).toBeInTheDocument()
  })

  it('dismisses banner after a successful simulated network switch', async () => {
    const onDismiss = vi.fn()



    render(
      <NetworkMismatchBanner
        configuredNetwork="testnet"
        walletNetwork="mainnet"
        walletType="hana"
        onDismiss={onDismiss}
      />
    )

    const switchButton = screen.getByText(/Switch to testnet/i)
    await userEvent.click(switchButton)

    await vi.waitFor(() => {
      expect(screen.queryByText('Wallet network mismatch')).not.toBeInTheDocument()
    })
  })
  it('re-detects after a rejected switch and keeps execution disabled for a mainnet quote', async () => {
    mockSwitchAdapter.switchNetwork.mockRejectedValueOnce(new Error('User rejected the request'))
    detectMock.mockResolvedValue('testnet')

    render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" />)
    await userEvent.click(screen.getByText(/Switch to mainnet/i))

    expect(await screen.findByText(/User rejected the request.*execution stays disabled/i)).toBeInTheDocument()
    expect(detectMock).toHaveBeenCalledWith('hana')
    expect(loadNetworkSwitchRecord()).toMatchObject({ outcome: 'rejected', observedNetwork: 'testnet', targetNetwork: 'mainnet' })
    expect(getNetworkExecutionGuard('mainnet')).toMatchObject({ allowed: false, reason: 'wallet-network-mismatch' })
    expect(screen.getByTestId('network-switch-outcome').getAttribute('data-outcome')).toBe('rejected')
  })

  it('treats a rejected request as applied when the wallet actually switched', async () => {
    const onDismiss = vi.fn()
    mockSwitchAdapter.switchNetwork.mockRejectedValueOnce(new Error('Request closed'))
    detectMock.mockResolvedValue('mainnet')

    render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" onDismiss={onDismiss} />)
    await userEvent.click(screen.getByText(/Switch to mainnet/i))

    await vi.waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1))
    expect(loadNetworkSwitchRecord()).toBeNull()
    expect(getNetworkExecutionGuard('mainnet').allowed).toBe(true)
  })

  it('reports uncertainty when the wallet network cannot be re-detected', async () => {
    mockSwitchAdapter.switchNetwork.mockRejectedValueOnce(new Error('Timed out'))
    detectMock.mockResolvedValue(null)

    render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" />)
    await userEvent.click(screen.getByText(/Switch to mainnet/i))

    expect(await screen.findByText(/could not confirm which network your wallet is on/i)).toBeInTheDocument()
    expect(getNetworkExecutionGuard('mainnet')).toMatchObject({ allowed: false, uncertain: true })
  })

  it('sends only one switch request while a response is outstanding', async () => {
    let resolveSwitch!: () => void
    mockSwitchAdapter.switchNetwork.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSwitch = resolve }))
    detectMock.mockResolvedValue('mainnet')

    render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" />)
    const button = screen.getByText(/Switch to mainnet/i)
    await userEvent.click(button)
    await userEvent.click(button)
    expect(mockSwitchAdapter.switchNetwork).toHaveBeenCalledTimes(1)
    expect(loadNetworkSwitchRecord()?.outcome).toBe('pending')
    expect(getNetworkExecutionGuard('mainnet')).toMatchObject({ allowed: false, reason: 'network-switch-pending' })

    await act(async () => { resolveSwitch() })
    await vi.waitFor(() => expect(loadNetworkSwitchRecord()).toBeNull())
  })

  it('persists a late wallet answer that arrives after the banner unmounted, without touching the UI', async () => {
    let rejectSwitch!: (e: Error) => void
    mockSwitchAdapter.switchNetwork.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectSwitch = reject }))
    detectMock.mockResolvedValue('testnet')
    const onDismiss = vi.fn()

    const { unmount } = render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" onDismiss={onDismiss} />)
    await userEvent.click(screen.getByText(/Switch to mainnet/i))
    unmount()

    await act(async () => { rejectSwitch(new Error('User rejected the request')) })
    await vi.waitFor(() => expect(loadNetworkSwitchRecord()?.outcome).toBe('rejected'))
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it('re-checks a switch that was pending when the page reloaded instead of re-sending it', async () => {
    saveNetworkSwitchRecord({
      attemptId: 'before-reload',
      walletType: 'hana',
      targetNetwork: 'mainnet',
      fromNetwork: 'testnet',
      observedNetwork: 'testnet',
      outcome: 'pending',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    })
    detectMock.mockResolvedValue('testnet')

    render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" />)

    expect(await screen.findByTestId('network-switch-recovered')).toBeInTheDocument()
    await vi.waitFor(() => expect(loadNetworkSwitchRecord()?.outcome).toBe('rejected'))
    expect(mockSwitchAdapter.switchNetwork).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(NETWORK_SWITCH_STORAGE_KEY)).toContain('before-reload')
  })

  it('cancels the delayed dismiss when the banner unmounts', async () => {
    const onDismiss = vi.fn()
    detectMock.mockResolvedValue('mainnet')
    const { unmount } = render(<NetworkMismatchBanner configuredNetwork="mainnet" walletNetwork="testnet" walletType="hana" onDismiss={onDismiss} />)
    await userEvent.click(screen.getByText(/Switch to mainnet/i))
    await vi.waitFor(() => expect(screen.queryByText('Wallet network mismatch')).not.toBeInTheDocument())
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(onDismiss).not.toHaveBeenCalled()
  })
})
