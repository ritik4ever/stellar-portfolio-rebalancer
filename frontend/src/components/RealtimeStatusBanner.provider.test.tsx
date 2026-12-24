import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach, Mock } from 'vitest'
import React, { useEffect, useState } from 'react'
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

const ActiveRebalanceHarness: React.FC = () => {
    const { addMessageListener } = useRealtimeConnection()
    const [execution, setExecution] = useState<{ status: string; updatedAt: number } | null>(null)

    useEffect(
        () =>
            addMessageListener((message) => {
                if (message.type !== 'portfolio_update' || message.event !== 'rebalance_execution') return
                const data = message.data as { status?: string; updatedAt?: number }
                if (!data?.status || typeof data.updatedAt !== 'number') return
                setExecution((prev) =>
                    prev && data.updatedAt! < prev.updatedAt
                        ? prev
                        : { status: data.status!, updatedAt: data.updatedAt! },
                )
            }),
        [addMessageListener],
    )

    return (
        <>
            <RealtimeStatusBanner />
            <output data-testid="execution-state">{execution?.status ?? 'idle'}</output>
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

    it('keeps the newest confirmed execution state and sends one retry through reconnect recovery', () => {
        render(
            <RealtimeConnectionProvider>
                <ActiveRebalanceHarness />
            </RealtimeConnectionProvider>,
        )

        act(() => {
            mockOptions.onReconnectInfo({ attempt: 1, maxAttempts: 5, nextRetryMs: 1000 })
            mockOptions.onStateChange('reconnecting')
        })

        const sendExecution = (status: string, updatedAt: number) =>
            act(() => {
                mockOptions.onMessage({
                    type: 'portfolio_update',
                    event: 'rebalance_execution',
                    data: { status, updatedAt },
                })
            })

        sendExecution('submitted', 1000)
        sendExecution('confirmed', 2000)
        expect(screen.getByTestId('execution-state')).toHaveTextContent('confirmed')

        const retry = screen.getByRole('button', { name: /retry/i })
        fireEvent.click(retry)
        fireEvent.click(retry)
        expect(mockClient.resume).toHaveBeenCalledTimes(1)

        act(() => {
            mockOptions.onReconnectInfo(null)
            mockOptions.onStateChange('connected')
        })
        expect(screen.getByRole('status')).toHaveTextContent(/live updates/i)

        sendExecution('submitted', 1000)
        expect(screen.getByTestId('execution-state')).toHaveTextContent('confirmed')
    })
})
