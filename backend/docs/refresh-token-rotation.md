# Refresh Token Rotation

Refresh tokens are single-use and rotate within a **family** (#1406).

## Families and generations

A family is one login session's chain of rotated refresh tokens.

- **Login** (`issueTokens`) opens a new family at generation 0.
- **Refresh** (`refreshTokens`) retires the presented token and issues generation *n+1*
  inside the same family. A user's other devices each have their own family.
- The retired token's hash is written to `refresh_token_rotations`, which is what makes
  a later replay detectable.

Every refresh token also carries its family id in the JWT (`fid`), alongside `jti`.

## Reuse detection

Presenting an already-rotated token is treated as a compromise signal — either the
token was stolen, or a legitimate client is racing itself:

1. The token is not in `refresh_tokens` (it was deleted on rotation).
2. It **is** in `refresh_token_rotations`, so this is a replay.
3. The whole family is revoked: marked `revoked` with reason `reused_rotated_token`,
   and every live token in it is deleted. Every session in that chain — including the
   attacker's freshly minted one — is logged out.
4. An audit event records the family id and the replayed generation.

Other families are untouched, so a compromise on one device does not sign the user out
everywhere. A live token whose family was revoked is refused on its next use.

The rotations index is authoritative and works without Redis. The Redis-backed
revocation list is still consulted as a fallback so tokens revoked by other paths
(logout-all) keep their existing behaviour.

## Rotation recovery and the unknown state (SPR-2026-377)

A rotation is no longer all-or-nothing. Before the next generation is written, the
request **claims** the rotated-out record as `in_progress`:

```
claim → retire the old token → issue generation n+1 → mark the record completed
```

Only the claim winner writes. Every other request sees one of these outcomes:

| Situation | `POST /api/auth/refresh` | What it means |
| --- | --- | --- |
| Claim won, rotation finished | `200` with the new pair | Normal rotation |
| Record `completed` | `401 UNAUTHORIZED`, family revoked | Proven replay |
| Record `in_progress`, claim is younger than `REFRESH_ROTATION_CLAIM_TIMEOUT_MS` | `409 REFRESH_STATE_UNKNOWN` with `Retry-After` | The outcome is not known yet |
| Record `in_progress`, claim is stale, attempts left | `200` with the new pair | The earlier attempt died; this one recovered the session |
| Attempt budget spent (`REFRESH_ROTATION_MAX_ATTEMPTS`) | `409 REFRESH_STATE_UNKNOWN` | Sign in again; no destructive action |
| Rotation fails while issuing | `409 REFRESH_STATE_UNKNOWN` | Retry after the claim timeout; the claim is taken over |

Rules that follow from this:

- **A retry cannot duplicate a committed rotation.** The claim is atomic
  (`INSERT … ON CONFLICT DO UPDATE … RETURNING` in Postgres), so exactly one request
  issues a generation. Losing the claim returns the unknown state, not a second pair.
- **A transient failure is not treated as an attack.** Reads are retried
  (`REFRESH_ROTATION_STATE_RETRIES`, default 2) and a failed write leaves the claim
  recoverable, so the family is not revoked. Only a finished rotation proves a replay.
- **Recovery is bounded.** Each token allows `REFRESH_ROTATION_MAX_ATTEMPTS` rotation
  attempts (default 3) and a claim is only taken over once it is older than
  `REFRESH_ROTATION_CLAIM_TIMEOUT_MS` (default 15000 ms). After that the client must
  authenticate again.
- Retries write no transfers and no business data — the only rotation write is the
  single token pair.

The client should treat `409 REFRESH_STATE_UNKNOWN` as retryable: wait for the
`Retry-After` delay, then call `/api/auth/refresh` again with the same token. If the
retry still answers `409`, or the answer becomes `401`, run the login flow.

## Storage

| Table | Purpose |
| --- | --- |
| `refresh_token_families` | `id`, `user_address`, `current_generation`, `revoked`, `revoked_reason` |
| `refresh_token_rotations` | `token_hash` → `family_id`, `generation`, `expires_at`, `status`, `attempt_count`, `claimed_at`, `completed_at`, `successor_jti` |
| `refresh_tokens` | gains `family_id` and `generation` columns |

Migrations: `015_refresh_token_families`, `016_refresh_rotation_recovery` (claim state).
`pruneExpiredRotations()` drops rotation records once the underlying token would have
expired anyway.

Tokens minted before this feature have no family; they are adopted into a new one on
their next rotation, so the very next refresh is protected.
