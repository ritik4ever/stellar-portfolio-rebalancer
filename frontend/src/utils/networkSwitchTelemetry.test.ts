import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({ trackEvent: vi.fn(), addBreadcrumb: vi.fn() }))
vi.mock('../analytics', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('../observability', () => ({ Sentry: { addBreadcrumb: mocks.addBreadcrumb } }))

import { WalletError } from './walletAdapters'
import {
    NETWORK_SWITCH_EVENT,
    isUserRejection,
    networkSwitchPhase,
    redactNetworkSwitchReference,
    reportNetworkSwitch,
    toNetworkSwitchPayload,
} from './networkSwitchTelemetry'

beforeEach(() => vi.clearAllMocks())

describe('networkSwitchTelemetry', () => {
    it('redacts attempt ids to a short reference', () => {
        expect(redactNetworkSwitchReference('0b9d7f2e-1c44-4a8e-9f13-7a2c5d6e8f90')).toBe('nsw-0b9d…8f90')
        expect(redactNetworkSwitchReference('nsw-lq2x9-abc')).toBe('nsw-lq2x9abc')
        expect(redactNetworkSwitchReference(null)).toBe('unavailable')
    })

    it('maps outcomes to pending, committed and not committed', () => {
        expect(networkSwitchPhase('pending')).toBe('pending')
        expect(networkSwitchPhase('applied')).toBe('committed')
        expect(networkSwitchPhase('rejected')).toBe('not_committed')
        expect(networkSwitchPhase('unconfirmed')).toBe('not_committed')
    })

    it('builds a whitelisted payload', () => {
        expect(toNetworkSwitchPayload({
            attemptId: '0b9d7f2e-1c44-4a8e-9f13-7a2c5d6e8f90',
            outcome: 'unconfirmed',
            targetNetwork: 'mainnet',
            fromNetwork: 'testnet',
            observedNetwork: null,
            walletType: 'freighter',
            reason: 'network-unreadable',
        })).toEqual({
            ref: 'nsw-0b9d…8f90',
            outcome: 'unconfirmed',
            phase: 'not_committed',
            to: 'mainnet',
            from: 'testnet',
            observed: 'unknown',
            walletType: 'freighter',
            reason: 'network-unreadable',
        })
    })

    it('emits to analytics and a Sentry breadcrumb', () => {
        const payload = reportNetworkSwitch({
            attemptId: 'abcd1234efgh5678',
            outcome: 'applied',
            targetNetwork: 'mainnet',
            fromNetwork: 'testnet',
            observedNetwork: 'mainnet',
        })
        expect(mocks.trackEvent).toHaveBeenCalledWith(NETWORK_SWITCH_EVENT, payload)
        expect(mocks.addBreadcrumb).toHaveBeenCalledWith({
            category: 'wallet.network',
            message: 'network switch committed (applied)',
            level: 'info',
            data: payload,
        })
    })

    it('never lets reporting failures escape', () => {
        mocks.trackEvent.mockImplementation(() => { throw new Error('blocked') })
        mocks.addBreadcrumb.mockImplementation(() => { throw new Error('blocked') })
        expect(() => reportNetworkSwitch({
            attemptId: 'x', outcome: 'pending', targetNetwork: 'mainnet', fromNetwork: null, observedNetwork: null,
        })).not.toThrow()
    })

    it('recognises wallet rejections', () => {
        expect(isUserRejection(new WalletError('x', 'USER_DECLINED'))).toBe(true)
        expect(isUserRejection(new Error('User declined the network switch'))).toBe(true)
        expect(isUserRejection(new Error('Request rejected by user'))).toBe(true)
        expect(isUserRejection(new Error('Extension crashed'))).toBe(false)
    })
})
