# Public Share Outcomes

Owners can publish a read-only snapshot of a portfolio at `GET /portfolio/share/:hash`, with an Open Graph card at `.../og.png`. Each lookup writes one log line and increments one counter, so operators can see why a link did or did not work.

## Reason codes

| `reasonCode` | `outcome` | HTTP | Meaning |
| --- | --- | --- | --- |
| `SHARE_RESOLVED` | `success` | 200 | The share is active and the snapshot was built. |
| `SHARE_NOT_FOUND` | `rejected` | 404 | No share exists for the hash. |
| `SHARE_PORTFOLIO_MISSING` | `rejected` | 404 | The share is active but its portfolio is gone. |
| `SHARE_REVOKED` | `rejected` | 410 | The owner had already revoked the share. |
| `SHARE_REVOKED_DURING_READ` | `rejected` | 410 | The owner revoked the share while the portfolio was loading. |
| `SHARE_EXPIRED` | `expired` | 410 | The share had already expired. |
| `SHARE_EXPIRED_DURING_READ` | `expired` | 410 | The share expired while the portfolio was loading. |
| `SHARE_LOOKUP_FAILED` | `error` | 500 | Storage failed. The route's own error log has the cause. |

`SHARE_RESOLVED` covers the lookup only. If drawing the card fails afterwards, look for `Render public share OG image failed`.

**Expiry.** Shares are currently stored without an expiry, so `expiresAt` is `null` and the `SHARE_EXPIRED*` codes do not occur yet. The lookup enforces `expiresAt` on any share record that carries one: a share is expired from that exact instant, and an unreadable value counts as expired.

**Reads that outlive the token.** Share responses are not paginated. The share is checked before the portfolio loads and again afterwards, so a share that ends in between returns 410 instead of a snapshot.

## Log fields

The message is `Public share outcome`, at `info` level, or `error` for `SHARE_LOOKUP_FAILED`.

| Field | Meaning |
| --- | --- |
| `event` | Always `public_share_outcome` |
| `surface` | `view` (JSON) or `og_image` |
| `outcome`, `reasonCode` | See the table above |
| `durationMs` | Time spent on the lookup |
| `scope` | Access the owner approved; always `read_only` |
| `approvedAt`, `revokedAt`, `expiresAt` | Share lifetime; `null` when not set |
| `portfolioBucket` | One of 16 buckets, not the portfolio ID |
| `requestId`, `correlation_id` | Redacted IDs, described below |

`scope`, the lifetime fields, and `portfolioBucket` are left out when no share was found.

## What is never logged

- **The share hash.** Anyone who has it can open the share. It is also too short to hash safely, so no digest is logged either. Request logs show `/portfolio/share/[REDACTED]`.
- **The owner address and the raw portfolio ID.**

Callers can put anything in `X-Correlation-Id` and `X-Request-Id`. On outcome lines, UUIDs (the format the backend generates) are kept, so they match the request logs. Any other value becomes `redacted:` plus the first 12 hex characters of its SHA-256. To find the outcome for such an ID:

```bash
printf %s "$CORRELATION_ID" | sha256sum | cut -c1-12
```

## Queries

Outcomes for one request, in Loki:

```logql
{service="stellar-portfolio-backend"} | json | event="public_share_outcome" | correlation_id="<id>"
```

Failed lookups over the last hour, in Prometheus:

```promql
sum by (surface, reason_code) (
  increase(stellar_portfolio_public_share_outcomes_total{outcome!="success"}[1h])
)
```

The metric's labels are `surface`, `outcome`, and `reason_code`, which gives at most 16 series.
