import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach, Mock } from 'vitest'
import React, { useEffect, useRef, useState } from 'react'
import { RealtimeConnectionProvider, useRealtimeConnection } from '../context/RealtimeConnectionContext'
import RealtimeStatusBanner from './RealtimeStatusBanner'
import { RebalancerWSClient } from '../services/websocket.client'

vi.mock('../services/websocket.client')

let mockClient: {
    connect: Mock
    disconnect: Mock
    send: Mock
    setPaused: Mock
    resume: Mock
}
let mockOptions: {
    onStateChange: (state: string) => void
    onReconnectInfo: (info: { attempt: number; maxAttempts: number; nextRetryMs: number } | null) => void
    onMessage: (data: unknown) => void
}

/**
 * Consumer fixture for an active rebalance. It keeps the newest confirmed
 * execution update from the realtime channel and ignores stale updates.
 */
const ActiveRebalanceFixture: React.FC = () => {
    const { state, addMessageListener } = useRealtimeConnection()
    const [execution, setExecution] = useState('idle')
    const latestTimestamp = useRef(0)

    useEffect(
        () =>
            addMessageListener((message) => {
                if (message.type !== 'portfolio_update' || message.event !== 'rebalance_execution') {
                    return
                }
                const data = message.data as {
                    executionId?: string
                    status?: string
                    updatedAt?: number
                }
                if (!data || typeof data.updatedAt !== 'number') return
                if (data.updatedAt < latestTimestamp.current) return
                latestTimestamp.current = data.updatedAt
                setExecution(`${data.executionId}:${data.status}`)
            }),
        [addMessageListener],
    )

    return (
        <>
            <RealtimeStatusBanner />
            <output data-testid="execution-state">{execution}</output>
            <output data-testid="connection-state">{state}</output>
        </>
    )
}

describe('RealtimeStatusBanner with RealtimeConnectionProvider', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockClient = {
            connect: vi.fn(),
            disconnect: vi.fn(),
            send: vi.fn(),
            setPaused: vi.fn(),
            resume: vi.fn(),
        }
        ;(RebalancerWSClient as unknown as Mock).mockImplementation(function (
            this: unknown,
            _url: unknown,
            options: typeof mockOptions,
        ) {
            mockOptions = options
            return mockClient
        })
    })

    afterEach(() => {
        cleanup()
    })

    it('keeps the newest confirmed execution state when stale events arrive after reconnect recovery', () => {
        render(
            <RealtimeConnectionProvider>
                <ActiveRebalanceFixture />
            </RealtimeConnectionProvider>,
        )

        act(() => {
            mockOptions.onReconnectInfo({ attempt: 1, maxAttempts: 5, nextRetryMs: 1000 })
            mockOptions.onStateChange('reconnecting')
        })
        expect(screen.getByText(/reconnecting/i)).toBeInTheDocument()

        act(() => {
            mockOptions.onMessage({
                type: 'portfolio_update',
                event: 'rebalance_execution',
                data: { executionId: 'exec-1', status: 'submitted', updatedAt: 1000 },
            })
            mockOptions.onMessage({
                type: 'portfolio_update',
                event: 'rebalance_execution',
                data: { executionId: 'exec-1', status: 'confirmed', updatedAt: 2000 },
            })
        })
        expect(screen.getByTestId('execution-state')).toHaveTextContent('exec-1:confirmed')

        act(() => {
            mockOptions.onReconnectInfo(null)
            mockOptions.onStateChange('connected')
        })
        expect(screen.getByRole('status')).toHaveTextContent(/live updates/i)

        act(() => {
            // A late event from the old connection must not replace confirmed state.
            mockOptions.onMessage({
                type: 'portfolio_update',
                event: 'rebalance_execution',
                data: { executionId: 'exec-1', status: 'submitted', updatedAt: 1000 },
            })
        })
        expect(screen.getByTestId('execution-state')).toHaveTextContent('exec-1:confirmed')
        expect(screen.getByTestId('connection-state')).toHaveTextContent('connected')
    })

    it('sends one reconnect request for repeated Retry clicks during an active rebalance', () => {
        render(
            <RealtimeConnectionProvider>
                <ActiveRebalanceFixture />
            </RealtimeConnectionProvider>,
        )

        act(() => {
            mockOptions.onReconnectInfo({ attempt: 2, maxAttempts: 5, nextRetryMs: 4000 })
            mockOptions.onStateChange('reconnecting')
        })

        const retry = screen.getByRole('button', { name: /retry/i })
        expect(retry).toBeEnabled()
        fireEvent.click(retry)
        fireEvent.click(retry)
        expect(mockClient.resume).toHaveBeenCalledTimes(1)
    })
})
