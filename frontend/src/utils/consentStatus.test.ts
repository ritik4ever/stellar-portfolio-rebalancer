import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('../config/api', () => ({
    api: { get: mocks.get },
    ENDPOINTS: { CONSENT_STATUS: '/api/v1/consent/status' },
}))

import { LEGAL_BUNDLE_VERSION, LEGAL_EFFECTIVE_DATE } from '../content/legalMetadata'
import { acknowledgeConsentDecision, beginConsentDecision, failConsentDecision } from './consentDecision'
import { legalDocumentText, publishLegalBundleVersion, sha256Hex } from './legalPolicyVersion'
import { UNVERSIONED_DOCUMENT_HASH, fetchCurrentConsent, isConsentCurrent } from './consentStatus'

const USER = 'GCONSENTSTATUSUSER'
const NEXT_VERSION = '2099.01.01'
const afterEffective = new Date(Date.parse(LEGAL_EFFECTIVE_DATE) + 1000).toISOString()
const beforeEffective = new Date(Date.parse(LEGAL_EFFECTIVE_DATE) - 1000).toISOString()

async function versionHash(version: string) {
    return (await sha256Hex(legalDocumentText(version)))!
}

beforeEach(() => {
    localStorage.clear()
    mocks.get.mockReset()
})

describe('isConsentCurrent', () => {
    it('uses the same empty-text hash the backend stores for unversioned saves', async () => {
        expect(await sha256Hex('')).toBe(UNVERSIONED_DOCUMENT_HASH)
    })

    it('accepts a record bound to the current policy version', async () => {
        const documentVersion = await versionHash(LEGAL_BUNDLE_VERSION)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(true)
    })

    it('rejects a record for an older version once a newer version is published', async () => {
        const documentVersion = await versionHash(LEGAL_BUNDLE_VERSION)
        publishLegalBundleVersion(NEXT_VERSION)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(false)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion: await versionHash(NEXT_VERSION) })).toBe(true)
    })

    it('rejects a record bound to any other version', async () => {
        const documentVersion = await versionHash('2024.01.01')
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion, termsAcceptedAt: afterEffective })).toBe(false)
    })

    it('accepts unversioned records only on or after the effective date', async () => {
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion: UNVERSIONED_DOCUMENT_HASH, termsAcceptedAt: afterEffective })).toBe(true)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion: null, termsAcceptedAt: afterEffective })).toBe(true)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion: UNVERSIONED_DOCUMENT_HASH, termsAcceptedAt: beforeEffective })).toBe(false)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion: null })).toBe(false)
    })

    it('falls back to the accepted flag when the API does not report documentVersion', async () => {
        expect(await isConsentCurrent(USER, { accepted: true })).toBe(true)
        expect(await isConsentCurrent(USER, { accepted: false })).toBe(false)
        expect(await isConsentCurrent(USER, null)).toBe(false)
    })

    it('lets the latest explicit withdrawal win over a stale server read', async () => {
        const documentVersion = await versionHash(LEGAL_BUNDLE_VERSION)
        const withdrawal = beginConsentDecision(USER, 'withdraw')
        // Pending withdrawal: still the latest explicit decision.
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(false)
        acknowledgeConsentDecision(USER, withdrawal)
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(false)
    })

    it('ignores a withdrawal the server never recorded', async () => {
        const documentVersion = await versionHash(LEGAL_BUNDLE_VERSION)
        failConsentDecision(USER, beginConsentDecision(USER, 'withdraw'))
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(true)
    })

    it('accepts again after a newer grant follows a withdrawal', async () => {
        const documentVersion = await versionHash(LEGAL_BUNDLE_VERSION)
        acknowledgeConsentDecision(USER, beginConsentDecision(USER, 'withdraw'))
        acknowledgeConsentDecision(USER, beginConsentDecision(USER, 'grant', { analytics: false, marketing: false, policyVersion: LEGAL_BUNDLE_VERSION }))
        expect(await isConsentCurrent(USER, { accepted: true, documentVersion })).toBe(true)
    })
})

describe('fetchCurrentConsent', () => {
    it('queries the consent status for the encoded user and resolves it', async () => {
        mocks.get.mockResolvedValue({ accepted: true, documentVersion: await versionHash(LEGAL_BUNDLE_VERSION) })
        expect(await fetchCurrentConsent('G A')).toBe(true)
        expect(mocks.get).toHaveBeenCalledWith('/api/v1/consent/status?userId=G%20A')
    })

    it('shows the gate when the status request fails', async () => {
        mocks.get.mockRejectedValue(new Error('offline'))
        expect(await fetchCurrentConsent(USER)).toBe(false)
    })
})
