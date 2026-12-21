/**
 * Deterministic fixtures for the network-mismatch recovery flow:
 * a wallet on testnet, an app (and rebalance quote) on mainnet, and a wallet
 * that rejects the programmatic network switch. No live wallet or funds.
 */
import { vi } from 'vitest'

export const QUOTE_NETWORK = 'mainnet' as const
export const WALLET_NETWORK = 'testnet' as const
export const QUOTED_AT_MS = Date.UTC(2026, 3, 1, 12, 0, 0)

/** Wallet adapter whose switchNetwork rejects like a user declining the prompt. */
export function createRejectingSwitchAdapter(message = 'User declined the network switch') {
    return {
        name: 'Fixture Wallet',
        type: 'freighter',
        isAvailable: vi.fn(() => true),
        connect: vi.fn(),
        isConnected: vi.fn(),
        disconnect: vi.fn(),
        signTransaction: vi.fn(),
        switchNetwork: vi.fn().mockRejectedValue(new Error(message)),
    }
}

/** A rebalance plan quoted on mainnet with two executable trades. */
export function mainnetQuotedPlan() {
    return {
        portfolioId: 'fixture-portfolio',
        network: QUOTE_NETWORK,
        totalValue: 1000,
        maxSlippagePercent: 1,
        estimatedSlippageBps: 100,
        estimatedFees: { xlm: 0.0005, usd: 0.0001, tradeCount: 2 },
        boundary: {
            reasonCode: 'TRADES_REQUIRED',
            trades: [
                { asset: 'XLM', action: 'buy' as const, amount: 100 },
                { asset: 'USDC', action: 'sell' as const, amount: 50 },
            ],
            quoteSnapshot: {
                prices: {
                    XLM: { timestamp: QUOTED_AT_MS / 1000 },
                    USDC: { timestamp: QUOTED_AT_MS / 1000 },
                },
                feedMeta: { degraded: false, staleOrLimited: false },
            },
        },
    }
}
