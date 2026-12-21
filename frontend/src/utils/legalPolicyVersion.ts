/**
 * legalPolicyVersion.ts — which legal bundle version a consent decision is for.
 *
 * The consent modal shows one legal bundle version (`LEGAL_BUNDLE_VERSION`,
 * fixed at build time). That version can become outdated while the modal is
 * open: a newer deploy loaded in another tab publishes its newer version here,
 * and this tab (still running the old bundle) can no longer show the current
 * documents. Saving consent from the outdated modal would record acceptance of
 * text that is no longer in force.
 *
 * This module:
 *  - publishes the running bundle's version to localStorage (newest wins), so
 *    every open tab learns when a newer version exists;
 *  - builds the `documentText` sent with a consent save, which the backend
 *    hashes into the stored `documentVersion`;
 *  - verifies that hash on the acknowledgement, so the visible result is only
 *    reported as committed for the version the user actually saw.
 */

import { useEffect, useState } from 'react'
import { LEGAL_BUNDLE_VERSION } from '../content/legalMetadata'

export const LEGAL_VERSION_STORAGE_KEY = 'spr:legal-bundle-version:v1'
export const LEGAL_VERSION_CHANGED_EVENT = 'spr:legal-bundle-version-changed'

/** Versions are `YYYY.MM.DD`-style strings; compare numerically per segment. */
export function compareLegalVersions(a: string, b: string): number {
    const pa = a.split('.').map((part) => Number.parseInt(part, 10))
    const pb = b.split('.').map((part) => Number.parseInt(part, 10))
    const len = Math.max(pa.length, pb.length)
    for (let i = 0; i < len; i++) {
        const x = Number.isFinite(pa[i]) ? pa[i] : 0
        const y = Number.isFinite(pb[i]) ? pb[i] : 0
        if (x !== y) return x < y ? -1 : 1
    }
    return 0
}

function isVersion(value: unknown): value is string {
    return typeof value === 'string' && /^\d+(\.\d+)*$/.test(value)
}

function storage(): Storage | null {
    try {
        return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
    } catch {
        return null
    }
}

function readPublished(): string | null {
    try {
        const value = storage()?.getItem(LEGAL_VERSION_STORAGE_KEY) ?? null
        return isVersion(value) ? value : null
    } catch {
        return null
    }
}

/** Newest legal bundle version known to any tab of this app (never older than this bundle). */
export function getLatestKnownLegalVersion(bundleVersion: string = LEGAL_BUNDLE_VERSION): string {
    const published = readPublished()
    return published && compareLegalVersions(published, bundleVersion) > 0 ? published : bundleVersion
}

/** Records `version` as the newest known version if it is newer than what is stored. */
export function publishLegalBundleVersion(version: string = LEGAL_BUNDLE_VERSION): void {
    const store = storage()
    if (!store || !isVersion(version)) return
    const published = readPublished()
    if (published && compareLegalVersions(published, version) >= 0) return
    try {
        store.setItem(LEGAL_VERSION_STORAGE_KEY, version)
    } catch {
        return
    }
    try {
        window.dispatchEvent(new Event(LEGAL_VERSION_CHANGED_EVENT))
    } catch {
        // ignore
    }
}

/**
 * Latest known legal version, updated live when another tab (or this one)
 * publishes a newer version.
 */
export function useLatestLegalVersion(bundleVersion: string = LEGAL_BUNDLE_VERSION): string {
    const [latest, setLatest] = useState(() => getLatestKnownLegalVersion(bundleVersion))
    useEffect(() => {
        publishLegalBundleVersion(bundleVersion)
        const refresh = () => setLatest(getLatestKnownLegalVersion(bundleVersion))
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === LEGAL_VERSION_STORAGE_KEY) refresh()
        }
        refresh()
        window.addEventListener(LEGAL_VERSION_CHANGED_EVENT, refresh)
        window.addEventListener('storage', onStorage)
        return () => {
            window.removeEventListener(LEGAL_VERSION_CHANGED_EVENT, refresh)
            window.removeEventListener('storage', onStorage)
        }
    }, [bundleVersion])
    return latest
}

/** Text sent as `documentText`; the backend stores its SHA-256 as `documentVersion`. */
export function legalDocumentText(version: string): string {
    return `legal-bundle:${version}`
}

export async function sha256Hex(text: string): Promise<string | null> {
    try {
        const subtle = globalThis.crypto?.subtle
        if (!subtle) return null
        const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text))
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    } catch {
        return null
    }
}

/**
 * - `match`: the backend stored the hash of the version the user saw.
 * - `mismatch`: it stored something else (e.g. an older backend ignoring
 *   `documentText`); the save is committed but not for a verifiable version.
 * - `unverified`: no version came back, or it could not be hashed here.
 */
export type PolicyVersionVerification = 'match' | 'mismatch' | 'unverified'

export async function verifyStoredDocumentVersion(
    shownVersion: string,
    storedDocumentVersion: unknown,
): Promise<PolicyVersionVerification> {
    if (typeof storedDocumentVersion !== 'string' || storedDocumentVersion.length === 0) return 'unverified'
    const expected = await sha256Hex(legalDocumentText(shownVersion))
    if (!expected) return 'unverified'
    return expected === storedDocumentVersion.toLowerCase() ? 'match' : 'mismatch'
}
