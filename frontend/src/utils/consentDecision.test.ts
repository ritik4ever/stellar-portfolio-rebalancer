import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    CONSENT_DECISION_PENDING_TTL_MS,
    acknowledgeConsentDecision,
    beginConsentDecision,
    failConsentDecision,
    getInterruptedConsentGrant,
    isConsentDecisionSuperseded,
    loadConsentDecision,
    redactConsentReference,
} from './consentDecision'

const USER = 'GUSERPUBLICKEYEXAMPLE'
const NOW = 1_800_000_000_000

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('consent decision versioning', () => {
    it('does not let a save acknowledged after a withdrawal re-grant consent', () => {
        const save = beginConsentDecision(USER, 'grant', { analytics: true, marketing: false }, NOW)
        const withdrawal = beginConsentDecision(USER, 'withdraw', undefined, NOW + 10)
        expect(withdrawal.version).toBe(save.version + 1)
        expect(acknowledgeConsentDecision(USER, withdrawal, NOW + 20).status).toBe('committed')

        // The save's acknowledgement arrives late.
        const late = acknowledgeConsentDecision(USER, save, NOW + 30)
        expect(late.status).toBe('superseded')
        if (late.status === 'superseded') expect(late.latest?.kind).toBe('withdraw')
        expect(loadConsentDecision(USER)).toMatchObject({ kind: 'withdraw', state: 'committed' })
        expect(isConsentDecisionSuperseded(USER, save)).toBe(true)
    })

    it('commits the latest decision and keeps failures from touching newer decisions', () => {
        const save = beginConsentDecision(USER, 'grant', { analytics: false, marketing: false }, NOW)
        const withdrawal = beginConsentDecision(USER, 'withdraw', undefined, NOW + 1)
        failConsentDecision(USER, save, NOW + 2)
        expect(loadConsentDecision(USER)).toMatchObject({ version: withdrawal.version, state: 'pending' })
        failConsentDecision(USER, withdrawal, NOW + 3)
        expect(loadConsentDecision(USER)?.state).toBe('failed')
    })

    it('resumes an interrupted identical save with the same reference (no duplicate record)', () => {
        const first = beginConsentDecision(USER, 'grant', { analytics: true, marketing: true }, NOW)
        // ...page reloads before the acknowledgement arrives...
        expect(getInterruptedConsentGrant(USER, NOW + 1000)?.requestRef).toBe(first.requestRef)
        const resumed = beginConsentDecision(USER, 'grant', { analytics: true, marketing: true }, NOW + 2000)
        expect(resumed.requestRef).toBe(first.requestRef)
        expect(resumed.version).toBe(first.version)
    })

    it('starts a new decision when the choices changed or the pending save expired', () => {
        const first = beginConsentDecision(USER, 'grant', { analytics: true, marketing: false }, NOW)
        const changed = beginConsentDecision(USER, 'grant', { analytics: false, marketing: false }, NOW + 1)
        expect(changed.requestRef).not.toBe(first.requestRef)
        expect(changed.version).toBe(first.version + 1)

        const later = NOW + CONSENT_DECISION_PENDING_TTL_MS + 10
        expect(getInterruptedConsentGrant(USER, later)).toBeNull()
        expect(beginConsentDecision(USER, 'grant', { analytics: false, marketing: false }, later).requestRef).not.toBe(changed.requestRef)
    })

    it('keeps decisions per user', () => {
        beginConsentDecision('user-a', 'withdraw', undefined, NOW)
        const b = beginConsentDecision('user-b', 'grant', { analytics: false, marketing: false }, NOW)
        expect(acknowledgeConsentDecision('user-b', b, NOW).status).toBe('committed')
    })
})

describe('redactConsentReference', () => {
    it('shortens references and never includes user data', () => {
        const decision = beginConsentDecision(USER, 'grant', { analytics: false, marketing: false }, NOW)
        const redacted = redactConsentReference(decision.requestRef)
        expect(redacted).toMatch(/^consent-[a-zA-Z0-9]{4}…[a-zA-Z0-9]{4}$/)
        expect(redacted).not.toContain(USER)
        expect(redactConsentReference(null)).toBe('unavailable')
        expect(redactConsentReference('consent-abc')).toBe('consent-abc')
    })
})

describe('policy version binding', () => {
  it('never resumes an interrupted save that was made for a different policy version', () => {
    const old = beginConsentDecision(USER, 'grant', { analytics: false, marketing: false, policyVersion: '2025.06.01' }, NOW)
    const next = beginConsentDecision(USER, 'grant', { analytics: false, marketing: false, policyVersion: '2026.01.01' }, NOW + 1)
    expect(next.requestRef).not.toBe(old.requestRef)
    expect(next.version).toBe(old.version + 1)
    expect(loadConsentDecision(USER)?.payload?.policyVersion).toBe('2026.01.01')
  })
})
