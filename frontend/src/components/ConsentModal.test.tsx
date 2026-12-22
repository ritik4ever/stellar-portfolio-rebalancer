import React from 'react'
import { render, screen, fireEvent, cleanup, renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import ConsentModal from './ConsentModal'
import { useRecordConsentMutation } from '../hooks/mutations/useConsentMutation'
import { api, ENDPOINTS } from '../config/api'

vi.mock('../hooks/mutations/useConsentMutation', () => ({
    useRecordConsentMutation: vi.fn()
}))

describe('ConsentModal', () => {
    const mockMutateAsync = vi.fn()
    const mockOnAccept = vi.fn()
    const mockOnOpenLegal = vi.fn()

    beforeEach(() => {
        vi.clearAllMocks()
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({
            mutateAsync: mockMutateAsync,
            isPending: false
        })
    })

    afterEach(() => {
        cleanup()
    })

    it('disables submit button initially', () => {
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        expect(screen.getByRole('button', { name: /accept and continue/i })).toBeDisabled()
    })

    it('enables submit button when all checkboxes are checked', () => {
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        expect(screen.getByRole('button', { name: /accept and continue/i })).toBeEnabled()
    })

    it('ensures each toggle can change without affecting the other', () => {
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const analyticsToggle = screen.getByTestId('consent-analytics-toggle')
        const marketingToggle = screen.getByTestId('consent-marketing-toggle')

        // Initial state: both toggles are false
        expect(analyticsToggle).not.toBeChecked()
        expect(marketingToggle).not.toBeChecked()

        // Toggle analytics ON -> analytics is true, marketing remains false
        fireEvent.click(analyticsToggle)
        expect(analyticsToggle).toBeChecked()
        expect(marketingToggle).not.toBeChecked()

        // Toggle marketing ON -> both are true
        fireEvent.click(marketingToggle)
        expect(analyticsToggle).toBeChecked()
        expect(marketingToggle).toBeChecked()

        // Toggle analytics OFF -> analytics is false, marketing remains true
        fireEvent.click(analyticsToggle)
        expect(analyticsToggle).not.toBeChecked()
        expect(marketingToggle).toBeChecked()

        // Toggle marketing OFF -> both are false
        fireEvent.click(marketingToggle)
        expect(analyticsToggle).not.toBeChecked()
        expect(marketingToggle).not.toBeChecked()
    })

    it('submits analytics=true, marketing=false when only analytics is toggled on', async () => {
        mockMutateAsync.mockResolvedValue(undefined)
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        fireEvent.click(checkboxes[3]) // analytics
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))
        expect(mockMutateAsync).toHaveBeenCalledWith({ analytics: true, marketing: false })
    })

    it('submits marketing=true, analytics=false when only marketing is toggled on', async () => {
        mockMutateAsync.mockResolvedValue(undefined)
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        fireEvent.click(checkboxes[4]) // marketing
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))
        expect(mockMutateAsync).toHaveBeenCalledWith({ analytics: false, marketing: true })
    })

    it('submits both analytics and marketing independently when both are toggled on', async () => {
        mockMutateAsync.mockResolvedValue(undefined)
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        fireEvent.click(checkboxes[3]) // analytics
        fireEvent.click(checkboxes[4]) // marketing
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))
        expect(mockMutateAsync).toHaveBeenCalledWith({ analytics: true, marketing: true })
    })

    it('defaults analytics and marketing to false when neither is toggled', async () => {
        mockMutateAsync.mockResolvedValue(undefined)
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))
        expect(mockMutateAsync).toHaveBeenCalledWith({ analytics: false, marketing: false })
    })

    it('disables checkboxes and submit button while submitting', () => {
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({
            mutateAsync: mockMutateAsync,
            isPending: true
        })
        render(<ConsentModal userId="user1" onAccept={mockOnAccept} onOpenLegal={mockOnOpenLegal} />)
        const checkboxes = screen.getAllByRole('checkbox')
        checkboxes.forEach(cb => expect(cb).toBeDisabled())
        expect(screen.getByRole('button', { name: /saving\.\.\./i })).toBeDisabled()
    })
})

describe('Consent API payload integration', () => {
    beforeEach(() => localStorage.clear())
    afterEach(() => {
        localStorage.clear()
        vi.restoreAllMocks()
    })

    it('submits the correct category-specific payload to the backend consent API', async () => {
        const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ accepted: true })
        const { useRecordConsentMutation: actualHook } = await vi.importActual<
            typeof import('../hooks/mutations/useConsentMutation')
        >('../hooks/mutations/useConsentMutation')

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })

        const { result } = renderHook(() => actualHook('user-456'), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        })

        // 1. Accept analytics, decline marketing
        await result.current.mutateAsync({ analytics: true, marketing: false })
        expect(postSpy).toHaveBeenLastCalledWith(
            ENDPOINTS.CONSENT_RECORD,
            {
                userId: 'user-456',
                terms: true,
                privacy: true,
                cookies: true,
                analytics: true,
                marketing: false,
                documentText: 'legal-bundle:2025.06.01',
            },
            { headers: { 'Idempotency-Key': expect.stringMatching(/^consent-/) } }
        )

        // 2. Decline analytics, accept marketing
        await result.current.mutateAsync({ analytics: false, marketing: true })
        expect(postSpy).toHaveBeenLastCalledWith(
            ENDPOINTS.CONSENT_RECORD,
            {
                userId: 'user-456',
                terms: true,
                privacy: true,
                cookies: true,
                analytics: false,
                marketing: true,
                documentText: 'legal-bundle:2025.06.01',
            },
            { headers: { 'Idempotency-Key': expect.stringMatching(/^consent-/) } }
        )

        // 3. Accept both
        await result.current.mutateAsync({ analytics: true, marketing: true })
        expect(postSpy).toHaveBeenLastCalledWith(
            ENDPOINTS.CONSENT_RECORD,
            {
                userId: 'user-456',
                terms: true,
                privacy: true,
                cookies: true,
                analytics: true,
                marketing: true,
                documentText: 'legal-bundle:2025.06.01',
            },
            { headers: { 'Idempotency-Key': expect.stringMatching(/^consent-/) } }
        )

        // 4. Default when neither is provided
        await result.current.mutateAsync({})
        expect(postSpy).toHaveBeenLastCalledWith(
            ENDPOINTS.CONSENT_RECORD,
            {
                userId: 'user-456',
                terms: true,
                privacy: true,
                cookies: true,
                analytics: false,
                marketing: false,
                documentText: 'legal-bundle:2025.06.01',
            },
            { headers: { 'Idempotency-Key': expect.stringMatching(/^consent-/) } }
        )
    })

    it('sends a fresh Idempotency-Key per decision and reuses it when resuming an interrupted save', async () => {
        const postSpy = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('Network down')).mockResolvedValue({ accepted: true })
        const { useRecordConsentMutation: actualHook } = await vi.importActual<
            typeof import('../hooks/mutations/useConsentMutation')
        >('../hooks/mutations/useConsentMutation')
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        const { result } = renderHook(() => actualHook('user-789'), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        })

        await expect(result.current.mutateAsync({ analytics: true, marketing: false })).rejects.toThrow('Network down')
        const failedKey = (postSpy.mock.calls[0][2] as any).headers['Idempotency-Key']

        const saved = await result.current.mutateAsync({ analytics: true, marketing: false })
        const retryKey = (postSpy.mock.calls[1][2] as any).headers['Idempotency-Key']
        expect(retryKey).not.toBe(failedKey) // a failed decision is not resumed
        expect(saved.decision).toMatchObject({ status: 'committed' })
        expect(saved.decision.reference).toMatch(/^consent-/)
        expect(saved.decision.reference).not.toContain('user-789')

        // Simulate a reload mid-save: identical choices resume the same key.
        const { beginConsentDecision } = await import('../utils/consentDecision')
        const interrupted = beginConsentDecision('user-789', 'grant', { analytics: false, marketing: true, policyVersion: '2025.06.01' })
        await result.current.mutateAsync({ analytics: false, marketing: true })
        expect((postSpy.mock.calls[2][2] as any).headers['Idempotency-Key']).toBe(interrupted.requestRef)
    })

    it('does not re-grant consent when the save acknowledgement arrives after a withdrawal', async () => {
        let resolveSave!: (value: unknown) => void
        const postSpy = vi.spyOn(api, 'post').mockImplementation((endpoint: string) => {
            if (endpoint === ENDPOINTS.CONSENT_RECORD) {
                return new Promise((resolve) => { resolveSave = resolve }) as any
            }
            return Promise.resolve({ accepted: false }) as any
        })
        vi.spyOn(api, 'delete').mockResolvedValue({ message: 'deleted' } as any)
        const actual = await vi.importActual<typeof import('../hooks/mutations/useConsentMutation')>('../hooks/mutations/useConsentMutation')
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        queryClient.setQueryData(actual.consentKeys.status('user-late'), { accepted: false })
        const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        const { result: save } = renderHook(() => actual.useRecordConsentMutation('user-late'), { wrapper })
        const { result: revoke } = renderHook(() => actual.useRevokeConsentMutation('user-late'), { wrapper })

        const savePromise = save.current.mutateAsync({ analytics: false, marketing: false })
        await vi.waitFor(() => expect(resolveSave).toBeTypeOf('function'))
        await revoke.current.mutateAsync()
        resolveSave({ accepted: true })
        const outcome = await savePromise

        expect(outcome.decision).toMatchObject({ status: 'superseded', reconciliation: 'withdrawal-reasserted' })
        expect(postSpy).toHaveBeenCalledWith(
            ENDPOINTS.CONSENT_REVOKE,
            { userId: 'user-late' },
            { headers: { 'Idempotency-Key': expect.stringMatching(/-reassert$/) } },
        )
        expect(queryClient.getQueryData(actual.consentKeys.status('user-late'))).toEqual({ accepted: false })
    })
})

describe('ConsentModal save outcome', () => {
    const onAccept = vi.fn()

    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
    })
    afterEach(() => {
        cleanup()
        localStorage.clear()
    })

    function acceptAll() {
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))
    }

    it('shows the pending reference, then the committed reference, and continues', async () => {
        let finish!: (value: unknown) => void
        // @ts-ignore
        useRecordConsentMutation.mockImplementation((_userId: string, options?: any) => ({
            isPending: false,
            mutateAsync: () => {
                options?.onDecisionStarted?.({ reference: 'consent-ab12…cd34', version: 1, resumed: false })
                return new Promise((resolve) => { finish = resolve })
            },
        }))
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)
        acceptAll()

        const status = await screen.findByTestId('consent-save-status')
        await vi.waitFor(() => expect(status.getAttribute('data-state')).toBe('pending'))
        expect(screen.getByTestId('consent-save-reference').textContent).toMatch(/Pending.*consent-ab12…cd34/)
        expect(onAccept).not.toHaveBeenCalled()

        finish({ decision: { status: 'committed', reference: 'consent-ab12…cd34', version: 1 } })
        await vi.waitFor(() => expect(onAccept).toHaveBeenCalledTimes(1))
        expect(status.getAttribute('data-state')).toBe('committed')
    })

    it('does not continue when the save was superseded by a withdrawal', async () => {
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({
            isPending: false,
            mutateAsync: vi.fn().mockResolvedValue({
                decision: { status: 'superseded', reference: 'consent-ef56…7890', version: 1, latestVersion: 2, reconciliation: 'withdrawal-reasserted' },
            }),
        })
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)
        acceptAll()

        expect(await screen.findByTestId('consent-save-superseded')).toHaveTextContent(/withdrawal still applies/i)
        expect(screen.getByTestId('consent-save-reference').textContent).toMatch(/Superseded by withdrawal.*consent-ef56…7890/)
        expect(onAccept).not.toHaveBeenCalled()
    })

    it('reports a save interrupted by a reload as pending, with its redacted reference', async () => {
        const { beginConsentDecision, redactConsentReference } = await import('../utils/consentDecision')
        const pending = beginConsentDecision('user1', 'grant', { analytics: false, marketing: false })
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({ isPending: false, mutateAsync: vi.fn() })
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)

        const notice = screen.getByTestId('consent-interrupted-save')
        expect(notice).toHaveTextContent(redactConsentReference(pending.requestRef))
        expect(notice.textContent).not.toContain(pending.requestRef)
    })
})

describe('Consent policy version invariants', () => {
    const onAccept = vi.fn()

    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
    })
    afterEach(() => {
        cleanup()
        localStorage.clear()
        vi.restoreAllMocks()
    })

    function checkRequired() {
        const checkboxes = screen.getAllByRole('checkbox')
        fireEvent.click(checkboxes[0])
        fireEvent.click(checkboxes[1])
        fireEvent.click(checkboxes[2])
    }

    it('blocks accepting when a newer policy version is published while the modal is open', async () => {
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({ isPending: false, mutateAsync: vi.fn() })
        const { LEGAL_VERSION_STORAGE_KEY } = await import('../utils/legalPolicyVersion')
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)
        checkRequired()
        expect(screen.getByRole('button', { name: /accept and continue/i })).toBeEnabled()

        act(() => {
            localStorage.setItem(LEGAL_VERSION_STORAGE_KEY, '2099.01.01')
            window.dispatchEvent(new StorageEvent('storage', { key: LEGAL_VERSION_STORAGE_KEY }))
        })

        expect(screen.getByTestId('consent-policy-outdated')).toHaveTextContent(/Version 2099\.01\.01.*still shows version 2025\.06\.01/)
        expect(screen.getByRole('button', { name: /accept and continue/i })).toBeDisabled()
    })

    it('does not continue when the policy changed before the save was confirmed', async () => {
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({
            isPending: false,
            mutateAsync: vi.fn().mockResolvedValue({
                decision: { status: 'committed', reference: 'consent-aa11…bb22', version: 1, policyVersion: '2025.06.01', policyVerification: 'match', supersedingPolicyVersion: '2099.01.01' },
            }),
        })
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)
        checkRequired()
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))

        const notice = await screen.findByTestId('consent-policy-notice')
        expect(notice).toHaveAttribute('data-kind', 'outdated')
        expect(notice).toHaveTextContent(/saved for version 2025\.06\.01, but version 2099\.01\.01/)
        expect(onAccept).not.toHaveBeenCalled()
    })

    it('asks for an explicit choice when the stored document version does not match the one shown', async () => {
        // @ts-ignore
        useRecordConsentMutation.mockReturnValue({
            isPending: false,
            mutateAsync: vi.fn().mockResolvedValue({
                decision: { status: 'committed', reference: 'consent-cc33…dd44', version: 1, policyVersion: '2025.06.01', policyVerification: 'mismatch', supersedingPolicyVersion: null },
            }),
        })
        render(<ConsentModal userId="user1" onAccept={onAccept} onOpenLegal={vi.fn()} />)
        checkRequired()
        fireEvent.click(screen.getByRole('button', { name: /accept and continue/i }))

        expect(await screen.findByTestId('consent-policy-notice')).toHaveTextContent(/different document version/)
        expect(onAccept).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
        expect(onAccept).toHaveBeenCalledTimes(1)
    })

    it('verifies the stored version and records the shown policy version with the decision', async () => {
        const { createHash } = await import('node:crypto')
        const stored = createHash('sha256').update('legal-bundle:2025.06.01', 'utf8').digest('hex')
        vi.spyOn(api, 'post').mockResolvedValue({ accepted: true, documentVersion: stored } as any)
        const actual = await vi.importActual<typeof import('../hooks/mutations/useConsentMutation')>('../hooks/mutations/useConsentMutation')
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        const { result } = renderHook(() => actual.useRecordConsentMutation('user-policy'), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        })

        const saved = await result.current.mutateAsync({ analytics: false, marketing: false })
        expect(saved.decision).toMatchObject({ status: 'committed', policyVersion: '2025.06.01', policyVerification: 'match', supersedingPolicyVersion: null })
        const { loadConsentDecision } = await import('../utils/consentDecision')
        expect(loadConsentDecision('user-policy')).toMatchObject({ state: 'committed', payload: { policyVersion: '2025.06.01' } })
    })

    it('keeps the withdrawal as the latest decision when a save for the shown version is acknowledged afterwards', async () => {
        let resolveSave!: (value: unknown) => void
        vi.spyOn(api, 'post').mockImplementation((endpoint: string) => {
            if (endpoint === ENDPOINTS.CONSENT_RECORD) return new Promise((resolve) => { resolveSave = resolve }) as any
            return Promise.resolve({ accepted: false }) as any
        })
        vi.spyOn(api, 'delete').mockResolvedValue({ message: 'deleted' } as any)
        const actual = await vi.importActual<typeof import('../hooks/mutations/useConsentMutation')>('../hooks/mutations/useConsentMutation')
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
        const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        const { result: save } = renderHook(() => actual.useRecordConsentMutation('user-order'), { wrapper })
        const { result: revoke } = renderHook(() => actual.useRevokeConsentMutation('user-order'), { wrapper })

        const pending = save.current.mutateAsync({ analytics: true, marketing: false })
        await vi.waitFor(() => expect(resolveSave).toBeTypeOf('function'))
        await revoke.current.mutateAsync()
        resolveSave({ accepted: true, documentVersion: 'whatever' })

        expect((await pending).decision.status).toBe('superseded')
        const { loadConsentDecision } = await import('../utils/consentDecision')
        expect(loadConsentDecision('user-order')).toMatchObject({ kind: 'withdraw', state: 'committed' })
        expect(queryClient.getQueryData(actual.consentKeys.status('user-order'))).toEqual({ accepted: false })
    })
})

