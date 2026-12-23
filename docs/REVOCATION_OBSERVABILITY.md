# Revocation propagation logs

`tokenRevocationService` emits structured `event=revocation_propagation` logs.
Filter by `scope=token|user`, `operation=write|check`, and `outcome`:

| Outcome | Meaning | Operator action |
| --- | --- | --- |
| `success` | The selected store accepted a revocation write. | Check `store`: `memory` is local to one process, not propagation to other instances. |
| `rejected` | A lookup found a revoked token or user. | Correlate with the caller's blocked request/session handling. This is a revocation decision, not confirmation of an HTTP response or WebSocket disconnect. |
| `cache_stale` | A Redis write failed, or a lookup failed and used the existing local fallback. Shared revocation state may be stale. | Check Redis availability and other instances. A failed write does not emit success. An allowed fallback result is not proof of fresh state. |
| `unavailable` | Initialization fell back to memory or the Redis transport emitted an error (`scope=store`). | Investigate Redis health and connection configuration. |

`correlation_id` is `rev-` followed by the SHA-256 digest of the request context's
correlation ID. It is stable within that request, bounded to 68 characters, and
never contains the raw header. Without request context, an operation receives
an opaque random-derived correlation ID. Neither credential subjects nor Redis
keys, addresses, error messages, bearer/session tokens, JWT IDs or cookies are
included. The logger context is scoped during emission so its mixin cannot add
the original correlation/request header. The caller's context is restored.

For an incident, group these events by the redacted ID, then inspect scope,
operation, store and outcome. Use an existing non-secret request correlation ID
to compute the same digest when correlating with other systems. A digest is
pseudonymous, not anonymization; apply the normal log access and retention policy.

This instrumentation preserves existing storage/TTL/fallback decisions. It does
not add a propagation guarantee, change fail-open behavior on Redis read errors,
or add HTTP/WebSocket enforcement. Consumers must call the revocation lookup to
produce rejection events; this service cannot confirm disconnected sessions.

Focused mocked regression tests (no Redis, network, or funds):

```sh
cd backend
npm test -- src/test/tokenRevocationObservability.test.ts
```

For store initialization, success means the client was initialized; it does not
confirm Redis connection readiness. Transport failures are reported separately.
