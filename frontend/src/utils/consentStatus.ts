/**
 * consentStatus.ts — one rule for "does this wallet currently have consent?",
 * shared by every consumer that gates on consent outside the consent modal
 * (App wallet-reconnect boot and the Landing wallet selection).
 *
 * The consent modal already binds a save to the policy version it showed
 * (legalPolicyVersion.ts) and orders grant/withdraw decisions
 * (consentDecision.ts). Without this module the other consumers trusted the
 * backend's bare `accepted` flag, so an acceptance of an older policy version,
 * or a withdrawal still being saved, could let a user past the gate.
 *
 * See docs/PRIVACY_CONSENT_ALIGNMENT.md, "Consent gate consumers".
 */

import { api, ENDPOINTS } from '../config/api'
import { LEGAL_EFFECTIVE_DATE } from '../content/legalMetadata'
import { loadConsentDecision } from './consentDecision'
import { getLatestKnownLegalVersion, verifyStoredDocumentVersion } from './legalPolicyVersion'

/** SHA-256 of the empty string: what the backend stores when no document text was sent. */
export const UNVERSIONED_DOCUMENT_HASH =
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export type ConsentStatusResponse = {
    accepted?: boolean
    termsAcceptedAt?: string | null
    documentVersion?: string | null
}

/**
 * Resolve a `GET /consent/status` response against the latest explicit decision
 * and the newest known policy version.
 *
 * 1. Not accepted on the server: no consent.
 * 2. The latest local decision is a withdrawal that was not rejected by the
 *    server (pending or committed): no consent, whatever a stale read says.
 * 3. A response without a `documentVersion` field comes from an API that
 *    predates versioning: its `accepted` flag is used unchanged.
 * 4. A record bound to the newest known version counts.
 * 5. An unversioned record (null, or the hash of empty text) counts only if it
 *    was accepted on or after the current version's effective date.
 * 6. A record bound to any other version is stale: no consent.
 */
export async function isConsentCurrent(
    userId: string,
    status: ConsentStatusResponse | null | undefined,
    policyVersion: string = getLatestKnownLegalVersion(),
    effectiveDate: string = LEGAL_EFFECTIVE_DATE,
): Promise<boolean> {
    if (!status?.accepted) return false

    const latest = loadConsentDecision(userId)
    if (latest?.kind === 'withdraw' && latest.state !== 'failed') return false

    if (!('documentVersion' in status)) return true

    const stored = status.documentVersion ?? null
    if (stored && stored.toLowerCase() !== UNVERSIONED_DOCUMENT_HASH) {
        return (await verifyStoredDocumentVersion(policyVersion, stored)) === 'match'
    }

    const acceptedAt = status.termsAcceptedAt ? Date.parse(status.termsAcceptedAt) : NaN
    const effectiveAt = Date.parse(effectiveDate)
    return Number.isFinite(acceptedAt) && Number.isFinite(effectiveAt) && acceptedAt >= effectiveAt
}

/**
 * Fetch the consent record and resolve it with {@link isConsentCurrent}.
 * Network or API errors resolve to `false`, which shows the consent gate.
 */
export async function fetchCurrentConsent(userId: string): Promise<boolean> {
    try {
        const status = await api.get<ConsentStatusResponse>(
            `${ENDPOINTS.CONSENT_STATUS}?userId=${encodeURIComponent(userId)}`,
        )
        return await isConsentCurrent(userId, status)
    } catch {
        return false
    }
}
