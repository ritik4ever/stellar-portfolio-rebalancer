/**
 * ConsentModal.tsx — ToS, Privacy, Cookie consent before using the app.
 * Users must accept all before proceeding. Links open Legal pages.
 */

import React, { useEffect, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { LEGAL_BUNDLE_VERSION, formatLegalVersionLabel } from '../content/legalMetadata'
import { useRecordConsentMutation, type ConsentSaveResult } from '../hooks/mutations/useConsentMutation'
import { getInterruptedConsentGrant, redactConsentReference } from '../utils/consentDecision'

interface ConsentModalProps {
    userId: string
    onAccept: () => void
    onOpenLegal: (doc: 'terms' | 'privacy' | 'cookies') => void
}

// Choices belong to the displayed policy and user, never a later policy bundle.
const ConsentModal: React.FC<ConsentModalProps> = (props) => (
    <ConsentForm key={`${props.userId}:${LEGAL_BUNDLE_VERSION}`} {...props} />
)

const ConsentForm: React.FC<ConsentModalProps> = ({ userId, onAccept, onOpenLegal }) => {
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])
    const [terms, setTerms] = useState(false)
    const [privacy, setPrivacy] = useState(false)
    const [cookies, setCookies] = useState(false)
    const [analytics, setAnalytics] = useState(false)
    const [marketing, setMarketing] = useState(false)
    const [error, setError] = useState<string | null>(null)
    // Redacted reference of the save in progress / last saved, so a user or
    // operator can tell a pending save from a committed one.
    const [saveReference, setSaveReference] = useState<string | null>(null)
    const [saveState, setSaveState] = useState<'idle' | 'pending' | 'committed' | 'superseded' | 'failed'>('idle')
    const [supersededDetail, setSupersededDetail] = useState<string | null>(null)
    // A save from a previous page load that never confirmed (e.g. reload mid-save).
    const [interruptedReference] = useState<string | null>(() => {
        const interrupted = getInterruptedConsentGrant(userId)
        return interrupted ? redactConsentReference(interrupted.requestRef) : null
    })
    const recordConsent = useRecordConsentMutation(userId, {
        onDecisionStarted: ({ reference }) => {
            setSaveReference(reference)
            setSaveState('pending')
        },
    })
    const submitting = recordConsent.isPending

    const allAccepted = terms && privacy && cookies


    const handleAccept = async () => {
        if (!allAccepted || submitting) return
        setError(null)
        setSupersededDetail(null)
        try {
            const result = (await recordConsent.mutateAsync({ analytics, marketing })) as ConsentSaveResult | undefined
            // A replaced policy form must not unlock the gate when its old save finishes.
            if (!mounted.current) return
            const outcome = result?.decision
            if (outcome) setSaveReference(outcome.reference)
            if (outcome?.status === 'superseded') {
                // The save was acknowledged after consent was withdrawn: the
                // withdrawal stands and the app must not continue as accepted.
                setSaveState('superseded')
                setSupersededDetail(
                    outcome.reconciliation === 'withdrawal-reassert-failed'
                        ? 'This save was acknowledged after you withdrew consent. We could not confirm the withdrawal with the server; please withdraw again or contact support with the reference below.'
                        : 'This save was acknowledged after you withdrew consent, so your withdrawal still applies. Accept again if you want to continue.',
                )
                return
            }
            setSaveState('committed')
            onAccept()
        } catch (e) {
            if (!mounted.current) return
            setSaveState('failed')
            setError(e instanceof Error ? e.message : 'Failed to save consent. Please try again.')
        }
    }


    return (
        <div className="fixed inset-0 bg-black/50 dark:bg-black/70 flex items-center justify-center z-50 p-4">
            <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6">
                <div className="flex items-center gap-2 mb-4">
                    <AlertCircle className="w-6 h-6 text-amber-500 flex-shrink-0" />
                    <h2 className="text-xl font-semibold text-gray-900 dark:text-white">
                        Accept to continue
                    </h2>
                </div>
                <p className="text-gray-600 dark:text-gray-400 text-sm mb-2">
                    To use the Portfolio Rebalancer you must accept the following. You can read each document before accepting.
                </p>
                <p
                    className="text-gray-500 dark:text-gray-500 text-xs mb-6"
                    data-testid="consent-legal-version"
                >
                    {formatLegalVersionLabel()}
                </p>
                <div className="space-y-4">
                    <label className="flex items-start gap-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={terms}
                            onChange={(e) => setTerms(e.target.checked)}
                            disabled={submitting}
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-gray-700 dark:text-gray-300 text-sm">
                            I accept the{' '}
                            <button
                                type="button"
                                onClick={() => onOpenLegal('terms')}
                                className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                            >
                                Terms of Service
                            </button>
                            {' '}(disclaimers, liability, smart contract risks).
                        </span>
                    </label>

                    <label className="flex items-start gap-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={privacy}
                            onChange={(e) => setPrivacy(e.target.checked)}
                            disabled={submitting}
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-gray-700 dark:text-gray-300 text-sm">
                            I accept the{' '}
                            <button
                                type="button"
                                onClick={() => onOpenLegal('privacy')}
                                className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                            >
                                Privacy Policy
                            </button>
                            {' '}(GDPR/CCPA compliant).
                        </span>
                    </label>

                    <label className="flex items-start gap-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={cookies}
                            onChange={(e) => setCookies(e.target.checked)}                            disabled={submitting}
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-gray-700 dark:text-gray-300 text-sm">
                            I accept the{' '}
                            <button
                                type="button"
                                onClick={() => onOpenLegal('cookies')}
                                className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                            >
                                Cookie Policy
                            </button>.
                        </span>
                    </label>
                </div>

                <div className="mt-6 pt-4 border-t border-gray-200 dark:border-gray-700 space-y-4">
                    <p className="text-gray-500 dark:text-gray-500 text-xs">
                        Optional: choose how we may use your data. These are not required to use the app.
                    </p>

                    <label className="flex items-start gap-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={analytics}
                            onChange={(e) => setAnalytics(e.target.checked)}
                            disabled={submitting}
                            data-testid="consent-analytics-toggle"
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-gray-700 dark:text-gray-300 text-sm">
                            Allow analytics cookies (helps us understand usage patterns).
                        </span>
                    </label>

                    <label className="flex items-start gap-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={marketing}
                            onChange={(e) => setMarketing(e.target.checked)}
                            disabled={submitting}
                            data-testid="consent-marketing-toggle"
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-gray-700 dark:text-gray-300 text-sm">
                            Allow marketing communications (product updates, offers).
                        </span>
                    </label>
                </div>
                
                {interruptedReference && saveState === 'idle' && (
                    <p
                        className="mt-4 p-3 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-800 dark:text-amber-300 text-sm"
                        data-testid="consent-interrupted-save"
                    >
                        A previous consent save (reference <code>{interruptedReference}</code>) was not confirmed before the page closed.
                        Accepting the same choices again completes that save without recording it twice.
                    </p>
                )}

                {supersededDetail && (
                    <div
                        role="alert"
                        className="mt-4 p-3 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-800 dark:text-amber-300 text-sm"
                        data-testid="consent-save-superseded"
                    >
                        {supersededDetail}
                    </div>
                )}

                <p
                    className="sr-only"
                    role="status"
                    aria-live="polite"
                    data-testid="consent-save-status"
                    data-state={saveState}
                    data-reference={saveReference ?? undefined}
                >
                    {saveState === 'pending' && saveReference ? `Saving consent, reference ${saveReference}.` : ''}
                    {saveState === 'committed' && saveReference ? `Consent saved, reference ${saveReference}.` : ''}
                </p>
                {saveReference && saveState !== 'idle' && (
                    <p className="mt-3 text-xs text-gray-500 dark:text-gray-400" data-testid="consent-save-reference">
                        {saveState === 'pending' ? 'Pending' : saveState === 'committed' ? 'Committed' : saveState === 'superseded' ? 'Superseded by withdrawal' : 'Not saved'}
                        {' · '}request reference <code>{saveReference}</code>
                    </p>
                )}

                {error && (
                    <div className="mt-4 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-lg text-red-800 dark:text-red-300 text-sm flex items-center gap-2">
                        <AlertCircle className="w-4 h-4 flex-shrink-0" />
                        {error}
                    </div>
                )}

                <div className="mt-6 flex justify-end">
                    <button
                        type="button"
                        onClick={handleAccept}
                        disabled={!allAccepted || submitting}
                        className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed text-white rounded-lg font-medium transition-colors"
                    >
                        {submitting ? 'Saving...' : 'Accept and continue'}
                    </button>
                </div>
            </div>
        </div>
    )
}

export default ConsentModal