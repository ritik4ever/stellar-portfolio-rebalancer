/**
 * consentDecision.ts — versioned consent decisions that survive interruption.
 *
 * Saving consent and withdrawing it are both network round trips, and their
 * acknowledgements can arrive late or out of order (slow network, retried
 * request, page reload while a save is in flight). Without ordering, a save
 * acknowledgement that arrives *after* the user withdrew consent would flip the
 * UI back to "accepted" — re-granting consent the user just withdrew.
 *
 * Each decision (grant or withdraw) gets a per-user, monotonically increasing
 * version and a random request reference. The reference doubles as the
 * request's `Idempotency-Key`, so a retried or resumed save is recorded once by
 * the backend. Only an acknowledgement for the *latest* version may change the
 * visible consent state; older ones are reported as `superseded`.
 *
 * The ledger is kept in localStorage so a save interrupted by a reload can be
 * resumed with the same reference (no duplicate record) and reported as
 * pending until it is confirmed.
 *
 * The request reference is random and contains no user data. Use
 * {@link redactConsentReference} when showing or logging it.
 */

export const CONSENT_DECISION_STORAGE_PREFIX = 'spr:consent-decision:v1:'

/** Pending decisions older than this are treated as abandoned. */
export const CONSENT_DECISION_PENDING_TTL_MS = 24 * 60 * 60 * 1000

export type ConsentDecisionKind = 'grant' | 'withdraw'

/**
 * - `pending`: sent, no acknowledgement observed yet (possibly interrupted).
 * - `committed`: acknowledged by the backend and still the latest decision.
 * - `failed`: the request failed; nothing was committed for this version.
 */
export type ConsentDecisionState = 'pending' | 'committed' | 'failed'

export interface ConsentGrantPayload {
    analytics: boolean
    marketing: boolean
    /** Legal bundle version shown when the user accepted. */
    policyVersion?: string
}

export interface ConsentDecisionRecord {
    version: number
    kind: ConsentDecisionKind
    state: ConsentDecisionState
    /** Random request reference; also sent as the Idempotency-Key header. */
    requestRef: string
    /** Optional categories for grants, used to decide whether a pending save can be resumed as-is. */
    payload?: ConsentGrantPayload
    createdAt: number
    updatedAt: number
}

/** What the caller learns when an acknowledgement (or failure) arrives. */
export type ConsentAckResult =
    | { status: 'committed'; record: ConsentDecisionRecord; reference: string }
    /** A newer decision (e.g. a withdrawal) was made after this request was sent; the ack must not change visible state. */
    | { status: 'superseded'; record: ConsentDecisionRecord | null; reference: string; latest: ConsentDecisionRecord | null }

function storage(): Storage | null {
    try {
        return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
    } catch {
        return null
    }
}

function keyFor(userId: string): string {
    return `${CONSENT_DECISION_STORAGE_PREFIX}${userId}`
}

function isRecord(value: unknown): value is ConsentDecisionRecord {
    if (!value || typeof value !== 'object') return false
    const r = value as Record<string, unknown>
    return typeof r.version === 'number' && Number.isInteger(r.version) && r.version > 0
        && (r.kind === 'grant' || r.kind === 'withdraw')
        && (r.state === 'pending' || r.state === 'committed' || r.state === 'failed')
        && typeof r.requestRef === 'string' && r.requestRef.length > 0
        && typeof r.createdAt === 'number'
        && typeof r.updatedAt === 'number'
}

export function createConsentRequestRef(): string {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `consent-${crypto.randomUUID()}`
        }
    } catch {
        // fall through
    }
    return `consent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Short, non-identifying form of a request reference, safe to show to users
 * and to put in logs or support tickets (e.g. `consent-1a2b…9f0e`).
 */
export function redactConsentReference(ref: string | null | undefined): string {
    if (!ref) return 'unavailable'
    const body = ref.startsWith('consent-') ? ref.slice('consent-'.length) : ref
    const compact = body.replace(/[^a-zA-Z0-9]/g, '')
    if (compact.length <= 8) return `consent-${compact}`
    return `consent-${compact.slice(0, 4)}…${compact.slice(-4)}`
}

export function loadConsentDecision(userId: string): ConsentDecisionRecord | null {
    const store = storage()
    if (!store || !userId) return null
    try {
        const raw = store.getItem(keyFor(userId))
        if (!raw) return null
        const parsed: unknown = JSON.parse(raw)
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

function saveConsentDecision(userId: string, record: ConsentDecisionRecord): void {
    const store = storage()
    if (!store || !userId) return
    try {
        store.setItem(keyFor(userId), JSON.stringify(record))
    } catch {
        // Storage unavailable: ordering still holds for this page via the returned record.
    }
}

export function clearConsentDecision(userId: string): void {
    const store = storage()
    if (!store || !userId) return
    try {
        store.removeItem(keyFor(userId))
    } catch {
        // ignore
    }
}

/**
 * A grant that was sent but never confirmed (e.g. the page reloaded mid-save)
 * and is still the latest decision. Expired pending records are ignored.
 */
export function getInterruptedConsentGrant(userId: string, now: number = Date.now()): ConsentDecisionRecord | null {
    const record = loadConsentDecision(userId)
    if (!record || record.kind !== 'grant' || record.state !== 'pending') return null
    if (now - record.createdAt > CONSENT_DECISION_PENDING_TTL_MS) return null
    return record
}

function samePayload(a?: ConsentGrantPayload, b?: ConsentGrantPayload): boolean {
    return !!a && !!b
        && a.analytics === b.analytics
        && a.marketing === b.marketing
        // Never resume a save made for a different policy version.
        && a.policyVersion === b.policyVersion
}

/**
 * Starts a new decision and makes it the latest. Any acknowledgement for an
 * earlier version is superseded from this point on.
 *
 * A grant whose categories match an interrupted pending grant resumes that
 * decision (same version and request reference), so the backend's idempotency
 * layer replays the original result instead of recording consent twice.
 */
export function beginConsentDecision(
    userId: string,
    kind: ConsentDecisionKind,
    payload?: ConsentGrantPayload,
    now: number = Date.now(),
): ConsentDecisionRecord {
    const previous = loadConsentDecision(userId)
    if (
        kind === 'grant'
        && previous
        && previous.kind === 'grant'
        && previous.state === 'pending'
        && now - previous.createdAt <= CONSENT_DECISION_PENDING_TTL_MS
        && samePayload(previous.payload, payload)
    ) {
        const resumed = { ...previous, updatedAt: now }
        saveConsentDecision(userId, resumed)
        return resumed
    }
    const record: ConsentDecisionRecord = {
        version: (previous?.version ?? 0) + 1,
        kind,
        state: 'pending',
        requestRef: createConsentRequestRef(),
        ...(payload ? { payload } : {}),
        createdAt: now,
        updatedAt: now,
    }
    saveConsentDecision(userId, record)
    return record
}

/**
 * Records the backend acknowledgement for `decision`. Only the latest version
 * is marked committed; an older one is reported as superseded and leaves the
 * stored (newer) decision untouched.
 */
export function acknowledgeConsentDecision(
    userId: string,
    decision: ConsentDecisionRecord,
    now: number = Date.now(),
): ConsentAckResult {
    const latest = loadConsentDecision(userId)
    const reference = redactConsentReference(decision.requestRef)
    // When storage is unavailable `latest` is null: trust the in-memory decision.
    if (latest && (latest.version !== decision.version || latest.requestRef !== decision.requestRef)) {
        return { status: 'superseded', record: decision, reference, latest }
    }
    const committed: ConsentDecisionRecord = { ...decision, state: 'committed', updatedAt: now }
    saveConsentDecision(userId, committed)
    return { status: 'committed', record: committed, reference }
}

/** Marks `decision` failed if it is still the latest; otherwise leaves the newer decision alone. */
export function failConsentDecision(userId: string, decision: ConsentDecisionRecord, now: number = Date.now()): void {
    const latest = loadConsentDecision(userId)
    if (latest && (latest.version !== decision.version || latest.requestRef !== decision.requestRef)) return
    saveConsentDecision(userId, { ...decision, state: 'failed', updatedAt: now })
}

/** True when `decision` is no longer the latest decision for `userId`. */
export function isConsentDecisionSuperseded(userId: string, decision: ConsentDecisionRecord): boolean {
    const latest = loadConsentDecision(userId)
    return !!latest && (latest.version !== decision.version || latest.requestRef !== decision.requestRef)
}
