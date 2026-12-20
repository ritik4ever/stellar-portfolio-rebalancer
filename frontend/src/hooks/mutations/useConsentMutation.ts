import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, ENDPOINTS } from '../../config/api'
import { LEGAL_BUNDLE_VERSION } from '../../content/legalMetadata'
import {
    compareLegalVersions,
    getLatestKnownLegalVersion,
    legalDocumentText,
    verifyStoredDocumentVersion,
    type PolicyVersionVerification,
} from '../../utils/legalPolicyVersion'
import {
    acknowledgeConsentDecision,
    beginConsentDecision,
    failConsentDecision,
    getInterruptedConsentGrant,
    redactConsentReference,
    type ConsentDecisionRecord,
} from '../../utils/consentDecision'

export const consentKeys = {
    all: ['consent'] as const,
    status: (userId: string) => [...consentKeys.all, 'status', userId] as const,
}

type ConsentStatus = {
    accepted: boolean
}

type ConsentMutationContext = {
    previous: ConsentStatus | undefined
}

/**
 * Outcome of a consent save, as seen by the UI.
 *
 * - `committed`: the backend acknowledged the save and it is still the user's
 *   latest decision.
 * - `superseded`: the acknowledgement arrived after a newer decision (a
 *   withdrawal). The save must not re-grant consent; the withdrawal is
 *   re-asserted with the backend. `reconciliation` says whether that worked.
 *
 * `reference` is a redacted request reference (also the Idempotency-Key the
 * backend saw) that users and operators can quote to tell the two apart.
 */
export type ConsentSaveOutcome =
    | {
        status: 'committed'
        reference: string
        version: number
        /** Legal bundle version the user saw and the save was sent for. */
        policyVersion?: string
        /** Whether the backend's stored documentVersion is the hash of that version. */
        policyVerification?: PolicyVersionVerification
        /** Newer legal version published before the acknowledgement arrived, if any. */
        supersedingPolicyVersion?: string | null
    }
    | {
        status: 'superseded'
        reference: string
        version: number
        latestVersion: number | null
        reconciliation: 'withdrawal-reasserted' | 'withdrawal-reassert-failed' | 'not-needed'
    }

export type ConsentSaveResult = Record<string, unknown> & { decision: ConsentSaveOutcome }

export interface RecordConsentOptions {
    /** Called once the save has a (redacted) request reference, before the request is sent. */
    onDecisionStarted?: (info: { reference: string; version: number; resumed: boolean }) => void
}

export function useRecordConsentMutation(userId: string, options: RecordConsentOptions = {}) {
    const queryClient = useQueryClient()
    const { onDecisionStarted } = options
    return useMutation({
        mutationFn: async (variables?: { analytics?: boolean; marketing?: boolean; policyVersion?: string }): Promise<ConsentSaveResult> => {
            // The modal can only display its own bundle's documents, so that is
            // the version being accepted unless the caller says otherwise.
            const policyVersion = variables?.policyVersion ?? LEGAL_BUNDLE_VERSION
            const payload = {
                analytics: variables?.analytics ?? false,
                marketing: variables?.marketing ?? false,
            }
            // Versioned decision: an interrupted identical save is resumed with
            // the same reference, which the backend replays instead of recording twice.
            const interrupted = getInterruptedConsentGrant(userId)
            const decision = beginConsentDecision(userId, 'grant', { ...payload, policyVersion })
            onDecisionStarted?.({
                reference: redactConsentReference(decision.requestRef),
                version: decision.version,
                resumed: interrupted?.requestRef === decision.requestRef,
            })
            let response: unknown
            try {
                response = await api.post(
                    ENDPOINTS.CONSENT_RECORD,
                    {
                        userId,
                        terms: true,
                        privacy: true,
                        cookies: true,
                        ...payload,
                        // Backend stores sha256(documentText) as documentVersion.
                        documentText: legalDocumentText(policyVersion),
                    },
                    { headers: { 'Idempotency-Key': decision.requestRef } },
                )
            } catch (error) {
                failConsentDecision(userId, decision)
                throw error
            }

            const ack = acknowledgeConsentDecision(userId, decision)
            const body = response && typeof response === 'object' ? (response as Record<string, unknown>) : {}
            if (ack.status === 'committed') {
                const policyVerification = await verifyStoredDocumentVersion(policyVersion, body.documentVersion)
                const latestPolicy = getLatestKnownLegalVersion(policyVersion)
                return {
                    ...body,
                    decision: {
                        status: 'committed',
                        reference: ack.reference,
                        version: decision.version,
                        policyVersion,
                        policyVerification,
                        supersedingPolicyVersion: compareLegalVersions(latestPolicy, policyVersion) > 0 ? latestPolicy : null,
                    },
                }
            }
            const reconciliation = ack.latest?.kind === 'withdraw'
                ? await reassertWithdrawal(userId, ack.latest)
                : 'not-needed'
            return {
                ...body,
                decision: {
                    status: 'superseded',
                    reference: ack.reference,
                    version: decision.version,
                    latestVersion: ack.latest?.version ?? null,
                    reconciliation,
                },
            }
        },
        onMutate: async (): Promise<ConsentMutationContext> => {
            await queryClient.cancelQueries({ queryKey: consentKeys.status(userId) })
            const previous = queryClient.getQueryData<ConsentStatus>(consentKeys.status(userId))
            queryClient.setQueryData<ConsentStatus>(consentKeys.status(userId), { accepted: true })
            return { previous }
        },
        onError: (_error, _variables, context) => {
            queryClient.setQueryData(consentKeys.status(userId), context?.previous)
        },
        onSuccess: (result) => {
            if (result?.decision?.status === 'superseded') {
                // A late save acknowledgement must not flip a withdrawal back to accepted.
                queryClient.setQueryData<ConsentStatus>(consentKeys.status(userId), { accepted: false })
            }
            queryClient.invalidateQueries({ queryKey: consentKeys.status(userId) })
        },
    })
}

/**
 * The backend may have applied a stale save after the withdrawal (requests
 * can be reordered in flight). Re-send the revoke, keyed to the withdrawal's
 * reference so repeats are de-duplicated, to keep the user's latest decision.
 */
async function reassertWithdrawal(
    userId: string,
    withdrawal: ConsentDecisionRecord,
): Promise<'withdrawal-reasserted' | 'withdrawal-reassert-failed'> {
    try {
        await api.post(
            ENDPOINTS.CONSENT_REVOKE,
            { userId },
            { headers: { 'Idempotency-Key': `${withdrawal.requestRef}-reassert` } },
        )
        return 'withdrawal-reasserted'
    } catch {
        return 'withdrawal-reassert-failed'
    }
}

export function useRevokeConsentMutation(userId: string) {
    const queryClient = useQueryClient()

    return useMutation({
        mutationFn: async () => {
            // Bump the decision version first so any in-flight save is superseded.
            const decision = beginConsentDecision(userId, 'withdraw')
            try {
                const response = await api.delete(ENDPOINTS.USER_DATA_DELETE(userId), {
                    headers: { 'Idempotency-Key': decision.requestRef },
                })
                acknowledgeConsentDecision(userId, decision)
                return { response, reference: redactConsentReference(decision.requestRef) }
            } catch (error) {
                failConsentDecision(userId, decision)
                throw error
            }
        },
        onMutate: async (): Promise<ConsentMutationContext> => {
            await queryClient.cancelQueries({ queryKey: consentKeys.status(userId) })
            const previous = queryClient.getQueryData<ConsentStatus>(consentKeys.status(userId))
            queryClient.setQueryData<ConsentStatus>(consentKeys.status(userId), { accepted: false })
            return { previous }
        },
        onError: (_error, _variables, context) => {
            queryClient.setQueryData(consentKeys.status(userId), context?.previous)
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: consentKeys.status(userId) })
        },
    })
}
