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

The rotations index is authoritative and works without Redis. If it has no record of
the token, the [revocation marks](#revocation-marks) are checked as a fallback.
Logging out, including logout-all, writes no marks: it deletes the refresh tokens, and
a deleted token is refused because it is no longer in `refresh_tokens`.

## Authority and Concurrency Guarantees

- **Bound account and claim validation**: Before rotating, `refreshTokens` verifies
  the JWT signature and checks that `sub` matches the stored token owner, `jti`
  matches the stored token id (when present), `fid` matches the stored family id
  (when present), and the family belongs to the same account.
- **Single-use atomic claim**: The presented token is deleted before a replacement
  is issued. If two refreshes arrive concurrently with the same token, only the
  winner rotates and issues a new token; the losing request is rejected with no
  duplicate token issuance or audit effects.
- **Verified revocation fallback**: In reuse detection, subjects are only trusted
  from signature-verified refresh tokens (or the authoritative family record), so
  forged or malformed tokens cannot revoke another account's sessions.

## Storage

| Table | Purpose |
| --- | --- |
| `refresh_token_families` | `id`, `user_address`, `current_generation`, `revoked`, `revoked_reason` |
| `refresh_token_rotations` | `token_hash` → `family_id`, `generation`, `expires_at` |
| `refresh_tokens` | gains `family_id` and `generation` columns |

Migration: `015_refresh_token_families`. `pruneExpiredRotations()` drops rotation
records once the underlying token would have expired anyway.

Tokens minted before this feature have no family; they are adopted into a new one on
their next rotation, so the very next refresh is protected.

## Revocation marks

A revocation mark records that a refresh token, or all of a user's sessions, must no
longer be trusted. `backend/src/services/tokenRevocation.ts` writes and reads them.

| Mark | Redis key | Lasts for |
| --- | --- | --- |
| Rotated token | `revoked_token:<sha256>` | The rest of the token's lifetime |
| All of a user's sessions | `revoked_user:<address>` | `JWT_REFRESH_EXPIRY_SEC` |

Redis shares marks between instances. Postgres also records every rotated token in
`refresh_token_rotations`, so a token mark that Redis missed or lost is still found.
User-wide marks are only in Redis, and nothing in production reads them yet.

An instance holds each mark in memory until Redis and Postgres both have it, or until it
expires. User-wide marks, and all marks when Postgres is not configured, are held until
they expire.

### When Redis fails

1. A failed write is retried, 3 attempts by default. A refresh does not wait for it: the
   old token is retired straight away, and the write runs in the background. Revoking all
   of a user's sessions does wait. Its retries take at most 1.8 seconds with the default
   settings and 17.5 seconds with the highest ones allowed.
2. If every attempt fails, the mark stays held, and the instance keeps treating the token
   as revoked.
3. Held marks are resent when Redis reconnects, even on an idle instance. They are also
   resent on later use of the service, at most once per
   `TOKEN_REVOCATION_REDIS_RECHECK_MS`, or sooner while more than
   `TOKEN_REVOCATION_MAX_HELD` marks are held.
4. An instance that started without Redis looks for it again on later use, at the same
   interval, if `REDIS_URL` or `REDIS_HOST` is set.

After startup, the first check of a mark or user-wide revocation waits up to
`TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS` for the connection, which then continues in the
background. A normal refresh does not wait.

Retries are safe to repeat. Every attempt writes the same key, value and absolute expiry
time, using `SET` with `PXAT` (Redis 6.2 or later). If a newer revocation has replaced the
mark, the retry writes the newer one. The database steps of a rotation run once, however
often the mark is retried.

A held mark is lost if the instance restarts before Redis accepts it. A rotated token is
still found in Postgres; a user-wide mark is not.

### Revocation state

`getRevocationState` returns one of three answers for a token:

| State | Meaning |
| --- | --- |
| `revoked` | This instance, Redis or Postgres has the mark. |
| `not_revoked` | Postgres was read and has no record of the rotation. Without Postgres: Redis was read and has no mark. |
| `unknown` | That store could not be read, and no other has the mark. |

With neither Postgres nor Redis configured, memory is the only store, so the answer is
never `unknown`, unless the default `localhost` Redis was in use and has stopped.

On `unknown`, a refresh still fails with `401`, because the token is not in
`refresh_tokens`. It does not revoke the user's other sessions: that needs a confirmed
mark, otherwise an unrecognised token sent during an outage could sign someone out.

### Log messages

All start with `[TOKEN_REVOCATION]` and show at most the first 8 characters of a token hash.

| Message | What it means |
| --- | --- |
| `Failed to store revocation mark in Redis, holding it to resend` | Every attempt failed. No action needed if Redis recovers. |
| `Resent held marks to Redis` | Held marks have reached Redis. |
| `All sessions revoked for user` | Redis has the mark. |
| `Sessions revoked for user on this instance only` | Redis does not have the mark. It is resent if Redis is configured. |
| `Revocation state unknown` | No store could confirm an answer. Check Redis and Postgres. |
| `Too many held marks, dropped some that Postgres still has` | A long Redis outage. Raise `TOKEN_REVOCATION_MAX_HELD` if needed. |

The retry and memory limits are set with the `TOKEN_REVOCATION_*` variables in
[ENVIRONMENT.md](../../docs/ENVIRONMENT.md#security--auth).
