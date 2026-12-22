/**
 * End-to-end (in-process) verification of network mismatch recovery.
 *
 * Wires the real NetworkMismatchBanner, networkSwitchRecovery store,
 * useNetworkExecutionGuard, useNetworkDetection poll and RebalanceConfirm
 * together. Only the wallet adapter, wallet network detection and the plan /
 * execution queries are mocked (deterministic fixtures, no live funds).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
    QUOTE_NETWORK,
    WALLET_NETWORK,
    createRejectingSwitchAdapter,
    mainnetQuotedPlan,
} from '../test/fixtures/networkMismatch'

const wallet = vi.hoisted(() => ({
    network: 'testnet' as string | null,
    adapter: null as any,
}))
const execute = vi.hoisted(() => ({ mutateAsync: vi.fn() }))

vi.mock('../utils/walletAdapters', async () => {
    const actual = await vi.importActual<typeof import('../utils/walletAdapters')>('../utils/walletAdapters')
    return { ...actual, getAdapter: vi.fn(() => wallet.adapter) }
})

vi.mock('../utils/networkDetection', async () => {
    const actual = await vi.importActual<typeof import('../utils/networkDetection')>('../utils/networkDetection')
    return { ...actual, detectWalletNetwork: vi.fn(async () => wallet.network) }
})

vi.mock('../utils/walletManager', () => ({
    walletManager: { getWalletType: () => 'freighter' },
}))

vi.mock('../hooks/queries/usePortfolioQuery', () => ({
    useRebalancePlan: () => ({
        data: plan,
        isLoading: false,
        isFetching: false,
        isError: false,
        error: null,
        refetch: vi.fn(),
    }),
    usePortfolioDetails: () => ({ data: { slippageTolerancePercent: 1 }, isLoading: false }),
}))

vi.mock('../hooks/mutations/usePortfolioMutations', () => ({
    useExecuteRebalanceMutation: () => ({ mutateAsync: execute.mutateAsync, isPending: false }),
}))

const plan = mainnetQuotedPlan()

import { NetworkMismatchBanner } from './NetworkMismatchBanner'
import RebalanceConfirm from './RebalanceConfirm'
import { useNetworkDetection } from '../hooks/useNetworkDetection'
import { getConfiguredNetwork } from '../utils/networkDetection'
import { getNetworkExecutionGuard, loadNetworkSwitchRecord, setObservedWalletNetwork } from '../utils/networkSwitchRecovery'

function NetworkPoller() {
    useNetworkDetection()
    return null
}

function Harness() {
    return (
        <>
            <NetworkPoller />
            <NetworkMismatchBanner configuredNetwork={QUOTE_NETWORK} walletNetwork={WALLET_NETWORK} walletType="freighter" />
            <RebalanceConfirm portfolioId="fixture-portfolio" open onClose={vi.fn()} />
        </>
    )
}

beforeEach(() => {
    vi.stubEnv('VITE_STELLAR_NETWORK', QUOTE_NETWORK)
    sessionStorage.clear()
    wallet.network = WALLET_NETWORK
    wallet.adapter = createRejectingSwitchAdapter()
    execute.mutateAsync.mockReset()
})

afterEach(() => {
    cleanup()
    sessionStorage.clear()
    setObservedWalletNetwork(null)
    vi.unstubAllEnvs()
    vi.useRealTimers()
})

describe('Network mismatch recovery — wallet on testnet, mainnet quote, switch rejected', () => {
    it('binds the quote to mainnet and keeps execution disabled after the switch is rejected', async () => {
        expect(getConfiguredNetwork()).toBe('mainnet')
        render(<Harness />)

        // The quote is bound to mainnet, and with the wallet on testnet execution is
        // disabled before any switch attempt: the network check alone blocks it.
        expect(screen.getByTestId('rebalance-quote-network')).toHaveTextContent('Quoted on Mainnet (Public).')
        await userEvent.click(screen.getByRole('checkbox', { name: /i reviewed the planned trades/i }))
        const before = await screen.findByTestId('rebalance-network-guard')
        expect(before).toHaveAttribute('data-reason', 'wallet-network-mismatch')
        expect(before).toHaveTextContent(/quoted on Mainnet \(Public\).*wallet is on Testnet/)
        expect(screen.getByRole('button', { name: /confirm rebalance/i })).toBeDisabled()

        await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

        expect(await screen.findByText(/User declined the network switch.*execution stays disabled/i)).toBeInTheDocument()
        expect(wallet.adapter.switchNetwork).toHaveBeenCalledTimes(1)
        expect(wallet.adapter.switchNetwork).toHaveBeenCalledWith('Public Global Stellar Network ; September 2015')

        // Persisted state and the visible result agree.
        expect(loadNetworkSwitchRecord()).toMatchObject({
            targetNetwork: 'mainnet', observedNetwork: 'testnet', outcome: 'rejected',
        })
        const guard = await screen.findByTestId('rebalance-network-guard')
        expect(guard).toHaveAttribute('data-reason', 'wallet-network-mismatch')
        expect(guard).toHaveAttribute('data-uncertain', 'false')
        expect(guard).toHaveTextContent(/quoted on Mainnet \(Public\).*wallet is on Testnet/)
        expect(screen.getByRole('button', { name: /confirm rebalance/i })).toBeDisabled()

        // Clicking confirm anyway cannot submit trades.
        await userEvent.click(screen.getByRole('button', { name: /confirm rebalance/i }))
        expect(execute.mutateAsync).not.toHaveBeenCalled()
    })

    it('reports uncertainty when the wallet network cannot be read after the rejection', async () => {
        render(<Harness />)
        wallet.network = null
        await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))

        const guard = await screen.findByTestId('rebalance-network-guard')
        expect(guard).toHaveAttribute('data-uncertain', 'true')
        expect(screen.getByText(/wallet network not confirmed/i)).toBeInTheDocument()
        expect(getNetworkExecutionGuard('mainnet')).toMatchObject({ allowed: false, reason: 'network-switch-unconfirmed' })
    })

    it('re-enables execution once the wallet is manually switched to mainnet and the poll sees it', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        render(<Harness />)
        await userEvent.click(screen.getByRole('button', { name: /switch to mainnet/i }))
        await screen.findByTestId('rebalance-network-guard')

        // The user switches the wallet by hand; the periodic detection (3 s) reconciles.
        wallet.network = 'mainnet'
        await act(async () => { await vi.advanceTimersByTimeAsync(3100) })

        await waitFor(() => expect(screen.queryByTestId('rebalance-network-guard')).not.toBeInTheDocument())
        expect(loadNetworkSwitchRecord()).toBeNull()
        await userEvent.click(screen.getByRole('checkbox', { name: /i reviewed the planned trades/i }))
        expect(screen.getByRole('button', { name: /confirm rebalance/i })).toBeEnabled()
    })
})
