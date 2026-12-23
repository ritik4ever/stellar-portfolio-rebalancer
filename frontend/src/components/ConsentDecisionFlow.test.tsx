import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ConsentGate from './ConsentGate'
import { api, ENDPOINTS } from '../config/api'
import { consentKeys, useRevokeConsentMutation } from '../hooks/mutations/useConsentMutation'
import { loadConsentDecision } from '../utils/consentDecision'

const policy = vi.hoisted(() => ({ version: '2025.06.01' }))
vi.mock('../content/legalMetadata', () => ({
    get LEGAL_BUNDLE_VERSION() { return policy.version },
    formatLegalVersionLabel: () => `Version ${policy.version}`,
}))
vi.mock('../config/api', () => ({
    api: { post: vi.fn(), delete: vi.fn() },
    ENDPOINTS: {
        CONSENT_RECORD: '/consent',
        CONSENT_REVOKE: '/consent/revoke',
        USER_DATA_DELETE: (userId: string) => `/user/${userId}/data`,
    },
}))

const USER = 'consent-flow-user'
const clients: QueryClient[] = []

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => { resolve = done })
    return { promise, resolve }
}

function WithdrawButton() {
    const revoke = useRevokeConsentMutation(USER)
    return <button onClick={() => revoke.mutate()}>Withdraw consent</button>
}

function mountFlow() {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    clients.push(client)
    client.setQueryData(consentKeys.status(USER), { accepted: false })
    const onAccept = vi.fn()
    const flow = () => (
        <QueryClientProvider client={client}>
            <ConsentGate userId={USER} onAccept={onAccept} onOpenLegal={() => undefined} />
            <WithdrawButton />
        </QueryClientProvider>
    )
    const view = render(flow())
    return { client, onAccept, rerender: () => view.rerender(flow()) }
}

function selectRequired() {
    screen.getAllByRole('checkbox').slice(0, 3).forEach((checkbox) => fireEvent.click(checkbox))
}

beforeEach(() => {
    localStorage.clear()
    policy.version = '2025.06.01'
    vi.resetAllMocks()
    vi.mocked(api.post).mockResolvedValue({ accepted: true })
    vi.mocked(api.delete).mockResolvedValue({ deleted: true })
})
afterEach(() => {
    cleanup()
    clients.splice(0).forEach((client) => client.clear())
    localStorage.clear()
})

describe('consent decisions through the gate, mutations, and ledger', () => {
    it('requires fresh choices when the policy version changes while the modal is open', async () => {
        const { rerender, onAccept, client } = mountFlow()
        selectRequired()
        fireEvent.click(screen.getAllByRole('checkbox')[3])
        rerender()
        expect(screen.getByRole('button', { name: 'Accept and continue' })).toBeEnabled()
        expect(screen.getAllByRole('checkbox')[3]).toBeChecked()

        policy.version = '2025.07.01'
        rerender()
        expect(screen.getByTestId('consent-legal-version')).toHaveTextContent('Version 2025.07.01')
        screen.getAllByRole('checkbox').forEach((checkbox) => expect(checkbox).not.toBeChecked())
        expect(screen.getByRole('button', { name: 'Accept and continue' })).toBeDisabled()
        expect(api.post).not.toHaveBeenCalled()
        expect(onAccept).not.toHaveBeenCalled()

        selectRequired()
        fireEvent.click(screen.getAllByRole('checkbox')[4])
        fireEvent.click(screen.getByRole('button', { name: 'Accept and continue' }))
        await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(1))
        expect(api.post).toHaveBeenCalledWith(ENDPOINTS.CONSENT_RECORD, {
            userId: USER, terms: true, privacy: true, cookies: true,
            analytics: false, marketing: true, documentText: 'legal-bundle:2025.07.01',
        }, { headers: { 'Idempotency-Key': expect.any(String) } })
        expect(loadConsentDecision(USER)).toMatchObject({
            kind: 'grant', state: 'committed', payload: { analytics: false, marketing: true, policyVersion: '2025.07.01' },
        })
        expect(client.getQueryData(consentKeys.status(USER))).toEqual({ accepted: true })
        expect(screen.getByTestId('consent-save-status')).toHaveAttribute('data-state', 'committed')
    })

    it('does not unlock a new policy form when an earlier policy save finishes', async () => {
        const save = deferred<{ accepted: boolean }>()
        vi.mocked(api.post).mockReturnValueOnce(save.promise)
        const { rerender, onAccept } = mountFlow()
        selectRequired()
        fireEvent.click(screen.getByRole('button', { name: 'Accept and continue' }))
        await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))

        policy.version = '2025.07.01'
        rerender()
        await act(async () => { save.resolve({ accepted: true }); await save.promise })
        await waitFor(() => expect(loadConsentDecision(USER)?.state).toBe('committed'))
        expect(onAccept).not.toHaveBeenCalled()
        expect(screen.getByTestId('consent-legal-version')).toHaveTextContent('Version 2025.07.01')
        expect(screen.getByRole('button', { name: 'Accept and continue' })).toBeDisabled()
        screen.getAllByRole('checkbox').forEach((checkbox) => expect(checkbox).not.toBeChecked())
    })
    it.each([false, true])('keeps withdrawal authoritative after a late save (reassert fails: %s)', async (reassertFails) => {
        const save = deferred<{ accepted: boolean }>()
        vi.mocked(api.post).mockImplementation(async (url) => {
            if (url === ENDPOINTS.CONSENT_RECORD) return save.promise
            if (url === ENDPOINTS.CONSENT_REVOKE && reassertFails) throw new Error('Offline')
            return { accepted: false }
        })
        const { client, onAccept } = mountFlow()
        selectRequired()
        fireEvent.click(screen.getByRole('button', { name: 'Accept and continue' }))
        await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
        const grant = loadConsentDecision(USER)!
        expect(screen.getByTestId('consent-save-status')).toHaveAttribute('data-state', 'pending')
        expect(onAccept).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole('button', { name: 'Withdraw consent' }))
        await waitFor(() => expect(loadConsentDecision(USER)).toMatchObject({ kind: 'withdraw', state: 'committed' }))
        const withdrawal = loadConsentDecision(USER)!
        expect(withdrawal.version).toBe(grant.version + 1)
        expect(api.delete).toHaveBeenCalledWith(ENDPOINTS.USER_DATA_DELETE(USER), {
            headers: { 'Idempotency-Key': withdrawal.requestRef },
        })
        await act(async () => { save.resolve({ accepted: true }); await save.promise })
        await waitFor(() => expect(screen.getByTestId('consent-save-status')).toHaveAttribute('data-state', 'superseded'))

        expect(onAccept).not.toHaveBeenCalled()
        expect(loadConsentDecision(USER)).toEqual(withdrawal)
        expect(client.getQueryData(consentKeys.status(USER))).toEqual({ accepted: false })
        expect(api.post).toHaveBeenLastCalledWith(ENDPOINTS.CONSENT_REVOKE, { userId: USER }, {
            headers: { 'Idempotency-Key': `${withdrawal.requestRef}-reassert` },
        })
        expect(screen.getByRole('alert')).toHaveTextContent(reassertFails
            ? 'We could not confirm the withdrawal with the server'
            : 'your withdrawal still applies')
    })
})
