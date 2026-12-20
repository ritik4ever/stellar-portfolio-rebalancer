import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { createHash } from 'node:crypto'
import {
    LEGAL_VERSION_STORAGE_KEY,
    compareLegalVersions,
    getLatestKnownLegalVersion,
    legalDocumentText,
    publishLegalBundleVersion,
    sha256Hex,
    useLatestLegalVersion,
    verifyStoredDocumentVersion,
} from './legalPolicyVersion'

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('compareLegalVersions', () => {
    it('compares date-style versions numerically', () => {
        expect(compareLegalVersions('2025.06.01', '2025.06.01')).toBe(0)
        expect(compareLegalVersions('2025.10.01', '2025.9.30')).toBe(1)
        expect(compareLegalVersions('2025.06.01', '2026.01.01')).toBe(-1)
    })
})

describe('published legal version', () => {
    it('keeps the newest version and never reports one older than this bundle', () => {
        expect(getLatestKnownLegalVersion('2025.06.01')).toBe('2025.06.01')
        publishLegalBundleVersion('2026.01.15')
        publishLegalBundleVersion('2025.06.01') // an older tab cannot roll it back
        expect(localStorage.getItem(LEGAL_VERSION_STORAGE_KEY)).toBe('2026.01.15')
        expect(getLatestKnownLegalVersion('2025.06.01')).toBe('2026.01.15')
        expect(getLatestKnownLegalVersion('2027.01.01')).toBe('2027.01.01')
    })

    it('ignores malformed stored values', () => {
        localStorage.setItem(LEGAL_VERSION_STORAGE_KEY, 'garbage')
        expect(getLatestKnownLegalVersion('2025.06.01')).toBe('2025.06.01')
    })

    it('updates live when another tab publishes a newer version', () => {
        const { result } = renderHook(() => useLatestLegalVersion('2025.06.01'))
        expect(result.current).toBe('2025.06.01')
        act(() => {
            localStorage.setItem(LEGAL_VERSION_STORAGE_KEY, '2026.02.01')
            window.dispatchEvent(new StorageEvent('storage', { key: LEGAL_VERSION_STORAGE_KEY }))
        })
        expect(result.current).toBe('2026.02.01')
    })
})

describe('verifyStoredDocumentVersion', () => {
    const expected = createHash('sha256').update(legalDocumentText('2025.06.01'), 'utf8').digest('hex')

    it('hashes exactly like the backend (sha256 of documentText)', async () => {
        expect(await sha256Hex(legalDocumentText('2025.06.01'))).toBe(expected)
    })

    it('distinguishes match, mismatch and unverified', async () => {
        expect(await verifyStoredDocumentVersion('2025.06.01', expected)).toBe('match')
        expect(await verifyStoredDocumentVersion('2025.06.01', createHash('sha256').update('', 'utf8').digest('hex'))).toBe('mismatch')
        expect(await verifyStoredDocumentVersion('2025.06.01', null)).toBe('unverified')
        expect(await verifyStoredDocumentVersion('2025.06.01', undefined)).toBe('unverified')
    })
})
