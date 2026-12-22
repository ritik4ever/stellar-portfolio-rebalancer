# Observability

This repository now includes a baseline observability stack for production debugging and alerting:

- Sentry for frontend and backend error tracking
- New Relic for optional backend APM
- Prometheus for metrics scraping
- Grafana for dashboards
- Loki + Promtail for centralized log aggregation
- Blackbox Exporter for external uptime probes and WebSocket handshake validation
- Alertmanager for alert routing

## Blackbox uptime probes
Prometheus scrapes the Blackbox Exporter to validate externally visible availability across the main public surfaces.
The current deployment probes:

- `http://frontend:80/` — frontend application root
- `http://backend:3001/readiness` — backend deep readiness check
- `http://backend:3001/health` — backend process liveness
- `http://backend:3001/` — backend public API root
- `http://backend:3001/api-docs` — backend API documentation page
- `http://backend:3001/` via WebSocket handshake using `Upgrade: websocket`

The blackbox configuration is stored in `deployment/observability/blackbox/blackbox.yml`, and Prometheus scrape jobs are defined in `deployment/observability/prometheus/prometheus.yml`.

### Synthetic WebSocket probe

WebSocket availability is measured directly rather than inferred from HTTP metrics. The `websocket` module in `blackbox.yml` issues a real RFC 6455 opening handshake — `Connection: Upgrade`, `Upgrade: websocket`, `Sec-WebSocket-Version: 13` and a fixed `Sec-WebSocket-Key` — and only records success when the server:

1. answers with status `101 Switching Protocols`,
2. echoes an `Upgrade: websocket` response header, and
3. returns the `Sec-WebSocket-Accept` digest derived from the probe's key.

Checking the accept digest matters because a `101` alone only proves something in front of the backend agreed to switch protocols. The digest is `SHA1(key + RFC 6455 GUID)` base64-encoded, so a correct value proves the peer that answered is a real WebSocket server that read the probe's key — not a proxy or load balancer echoing a status line.

The probe target is the backend root URL. `backend/src/index.ts` routes every upgrade request that is not under `/ws/portfolio/` onto the robust broadcast socket, so the root URL is the externally reachable WS entrypoint and needs no authentication to complete a handshake.

The `portfolio-websocket` scrape job runs the probe every 30s with a 15s timeout — its own interval rather than the 15s global default, to keep handshake churn on the socket low while still detecting an outage inside one alert evaluation window.

Failures feed the existing Prometheus/Alertmanager pipeline through two rules in `prometheus/alerts.yml`:

| Alert | Fires when | Severity | Route |
| --- | --- | --- | --- |
| `WebSocketHandshakeFailed` | `probe_success == 0` for 5m | critical | pages on-call, suppressed while `BackendDown` is firing |
| `WebSocketProbeStalled` | no `probe_success` sample for 10m | warning | non-paging warnings channel |

`WebSocketProbeStalled` covers the blind spot where the exporter itself is down: without it, a missing probe looks identical to a healthy one.

To probe a deployed environment, add its public WS origin to the `portfolio-websocket` job targets. Use the `http://` or `https://` scheme (not `ws://`) — the blackbox HTTP prober performs the upgrade over an ordinary HTTP request.

## Backend

Backend observability is enabled with environment variables in [backend/.env.example](C:\Users\HP\Documents\students\drips\stellar-portfolio-rebalancer\backend.env.example).

- `SENTRY_ENABLED=true` and `SENTRY_DSN=...` send unhandled backend exceptions to Sentry.
- `SENTRY_ENVIRONMENT` should match the deployed tier, and `SENTRY_RELEASE` should be the full git SHA of the backend build.
- `NEW_RELIC_ENABLED=true` and `NEW_RELIC_LICENSE_KEY=...` enable backend APM.
- `METRICS_ENABLED=true` exposes Prometheus metrics at `GET /metrics`.

The deploy workflow resolves those values automatically before the Docker build starts. It writes:

- `SENTRY_RELEASE`
- `SENTRY_ENVIRONMENT`
- `LOG_DEPLOYMENT_ENV`

The values are sourced from the current git SHA and the target environment so backend logs, metrics, and Sentry events all point at the same deployment.

The backend publishes:

- request count and latency metrics
- in-flight request gauge
- readiness status gauge
- BullMQ queue depth metrics
- portfolio persistence outcomes (`stellar_portfolio_portfolio_persistence_outcomes_total`)
- structured JSON logs for Loki ingestion

`portfolio_persistence_outcomes_total` distinguishes `success`, `delayed`, and
`blocked` rebalance-history writes. It is partitioned by bounded `source`,
`event_status`, and `state_transition` labels. For example, this query shows
blocked writes over the last hour:

```promql
sum by (source, event_status, state_transition) (
  increase(stellar_portfolio_portfolio_persistence_outcomes_total{outcome="blocked"}[1h])
)
```

Write-failure logs include the operation, retry availability, duration,
portfolio bucket, and safe database error code, without emitting raw portfolio
IDs or database error messages. See [Portfolio Persistence](./PORTFOLIO_PERSISTENCE.md)
for outcome definitions and retry semantics.

### Queue Metrics Cardinality

Prometheus queue depth is exported as `stellar_portfolio_queue_jobs` with two bounded labels:

- `queue`: one of `portfolio-check`, `rebalance`, or `analytics-snapshot`
- `state`: one of `waiting`, `active`, `completed`, `failed`, or `delayed`

The `/metrics` collector intentionally iterates only this static queue/state allowlist. It does not create time series from job IDs, portfolio IDs, job names, trigger sources, correlation IDs, or dynamically discovered queue names. This keeps the queue metric cardinality capped at 15 series while preserving the dimensions needed for queue-depth dashboards and failed-job alerts. If an allowed queue cannot be reached, the backend logs a warning with the queue name and exports zeroes for that queue so operators can correlate the scrape with Redis or BullMQ readiness checks.

## Frontend

Frontend Sentry is configured at build time through Vite env vars in [frontend/.env.example](C:\Users\HP\Documents\students\drips\stellar-portfolio-rebalancer\frontend.env.example).

- `VITE_SENTRY_ENABLED=true`
- `VITE_SENTRY_DSN=...`
- `VITE_SENTRY_ENVIRONMENT` should match the deployed tier.
- `VITE_SENTRY_RELEASE` should be the full git SHA of the frontend build.

An application error boundary captures render failures and reports them to Sentry.

Wallet network switch attempts emit a `wallet_network_switch` analytics event and a `wallet.network` Sentry breadcrumb per phase (`pending`, `committed`, `not_committed`), keyed by a redacted `nsw-…` reference. See [Wallet troubleshooting](WALLET_TROUBLESHOOTING.md#switch-rejected-timed-out-or-interrupted-by-a-reload).



## Running The Stack

For the easiest and most robust setup, you can boot the local observability stack with a single command that validates prerequisites (Docker, daemon running, port conflicts), builds and runs the stack in the background, waits/polls all service health endpoints, and runs the health smoke tests:

```bash
npm run observability:up
```

Alternatively, you can execute the bootstrap script directly:

```bash
./scripts/bootstrap-observability.sh
```

Other helper commands:

- **Check service status:** `npm run observability:status`
- **Tear down the stack and clean data volumes:** `npm run observability:down`
- **Tear down without cleaning volumes:** `docker compose -f deployment/docker-compose.yml --profile monitoring down`

If you prefer to run the stack manually in the foreground:

```bash
docker compose -f deployment/docker-compose.yml --profile observability up --build
```

Main endpoints:

- App: `http://localhost:3000`
- Backend: `http://localhost:3001`
- Prometheus: `http://localhost:9090`
- Alertmanager: `http://localhost:9093`
- Grafana: `http://localhost:3003`
- Loki: `http://localhost:3100`

## Dashboards And Alerts

Grafana provisions:

- a Prometheus datasource
- a Loki datasource
- the `Portfolio Observability Overview` dashboard
- the `Queue Operations & Worker Lag` dashboard (for operational queue monitoring)

Prometheus alerts are preconfigured for:

- backend metrics endpoint down
- backend readiness failures
- frontend uptime failures
- WebSocket handshake failures and a stalled WebSocket probe
- elevated backend 5xx rate
- failed rebalance queue jobs
- stale Reflector price rows observed in the last 15 minutes
- excessive fallback price usage over the last hour

When one of those alerts fires, cross-check the matching Sentry release and environment tags before debugging the stack. That narrows the search to the exact build that produced the failure.

The backend exports dedicated price-quality metrics:

- `stellar_portfolio_price_feed_resolutions_total`
- `stellar_portfolio_reflector_stale_prices_total`
- `stellar_portfolio_reflector_fallback_usage_total`

Price-feed result signal (SPR-2026-284): report `ok`, `delayed`, or `blocked`
when the oracle feed turns stale, together with the owner action, so success,
transient delay, and blocked work are distinguishable at a glance.

Alertmanager ships non-critical alerts to `http://host.docker.internal:5001/alerts` by default. Replace those receivers with your Slack or webhook destination before production rollout. Critical alerts page the on-call engineer instead — see below.

## On-Call Escalation Policy

Alert routing lives in `deployment/observability/alertmanager/alertmanager.yml`. Severity decides the channel, and only `critical` wakes a human:

| Severity | Receiver | Channel | Group wait | Re-notify |
| --- | --- | --- | --- | --- |
| `critical` | `oncall-pagerduty` | PagerDuty (or Opsgenie) page | 10s | 1h |
| `warning` | `slack-warnings` | Slack, no paging | 30s | 12h |
| `info` | `diagnostic-logs` | Log sink, no paging | 1m | 24h |

### Choosing a vendor

Both a PagerDuty and an Opsgenie receiver are defined. The `severity: critical` route points at `oncall-pagerduty`; switch vendors by changing that route's `receiver` to `oncall-opsgenie`. **Route to one vendor only** — pointing at both would page the on-call engineer twice for every incident.

Credentials are read from files mounted read-only at `/etc/alertmanager/secrets`, backed by `deployment/observability/alertmanager/oncall-secrets/` on the host. See the README in that directory for the file names and setup command; the key files themselves are git-ignored. Without a key file, critical alerts fail to deliver and Alertmanager logs a notification error.

### Avoiding duplicate pages

Three mechanisms keep one incident to one page:

1. **Coarse grouping.** The critical route groups by `subsystem` + `service` rather than `alertname`, so several rules tripping on the same outage land in one notification.
2. **Stable deduplication identity.** Alertmanager derives the PagerDuty `dedup_key` from that group key, and the Opsgenie receiver pins `alias` to `stellar-portfolio-<subsystem>-<service>`. Repeat evaluations update the open incident instead of opening a new one, and the resolved notification closes it.
3. **Inhibition rules.** A firing `critical` alert suppresses `warning` and `info` alerts for the same `subsystem` + `service`. `BackendDown` additionally suppresses the blackbox probe alerts that depend on the backend (`BackendReadinessFailed`, `BackendApiRootFailed`, `ApiDocsProbeFailed`, `WebSocketHandshakeFailed`), since the process being down is their root cause.

### Escalation path

1. **0–10s** — a critical alert fires; Alertmanager holds it for `group_wait` to collect related alerts into the same page.
2. **10s** — the page reaches the primary on-call engineer. The payload carries `alertname`, `subsystem`, `service`, the firing-alert count, and a link back to this document.
3. **Acknowledge and triage.** Cross-check the matching Sentry release and environment tags first — that narrows the search to the exact build that produced the failure. See [TRIAGE.md](TRIAGE.md).
4. **1h unacknowledged** — Alertmanager re-notifies (`repeat_interval: 1h`). Configure secondary-responder escalation in the PagerDuty/Opsgenie escalation policy itself, not here; Alertmanager only delivers the page.
5. **Resolution.** Alertmanager sends a resolve notification (`send_resolved: true`) and the incident closes automatically when the underlying alert stops firing.

Adding a new critical alert requires `severity: critical` plus `subsystem` and `service` labels. Without those two labels the alert still pages, but it groups on its own and cannot be inhibited by a related root-cause alert.

### Queue Operations Dashboard

The **Queue Operations & Worker Lag** dashboard (`queue-operations`) provides real-time visibility into background job processing health. It is designed to help maintainers understand queue depth, worker capacity, and failure patterns.

**Key Panels:**

1. **Queue Waiting Jobs** – Jobs queued but not yet processing. High values indicate workers are not keeping up with demand.
2. **Active Workers (Processing)** – Number of workers actively executing jobs per queue. Zero workers with waiting jobs indicates a worker failure or scale issue.
3. **Failed Jobs** – Count of failed jobs per queue. Rising trend indicates systematic issues.
4. **Delayed Jobs (Retrying)** – Jobs scheduled for retry due to transient failures. Normal under load; sustained high values indicate persistent issues.
5. **Completed Jobs (Drain Rate)** – Successfully processed jobs. The slope of this line shows how fast queues are being drained.
6. **Total Queue Backlog** – Sum of waiting, delayed, and failed jobs. The primary metric for operational health; should trend toward zero.
7. **Worker Lag Ratio** – Ratio of (waiting + delayed) jobs to active workers. Values > 5 indicate backlog accumulation; > 10 indicates critical lag.
8. **Queue Composition by State** – Stacked view of all job states over time. Helps identify when failures or delays spike.
9. **Queue Worker Logs** – Real-time logs from queue workers for troubleshooting.
10. **Error and Failure Logs** – Error-level logs for quick diagnosis of systematic issues.

**Time Range and Refresh:**

- Default view: last 1 hour of data
- Auto-refresh: 10 seconds (configurable)
- Suitable for live incident response and post-incident analysis

**Interpreting Queue Health:**

- **Healthy**: Waiting queue empty, active workers > 0, low failure rate, drain rate > 0.
- **Warning**: Small backlog (1–50 jobs), worker lag 5–10, failure rate 10–30%.
- **Critical**: Large backlog (>100 jobs), worker lag >10, failure rate >30%, no active workers, or persistent delays.

See [Queue Metrics Reference](#queue-metrics-reference) for metric definitions.

## Queue Metrics Reference

The backend exposes the following Prometheus metrics for queue monitoring:

| Metric                                 | Labels           | Description                                                                                |
| -------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| `stellar_portfolio_queue_jobs`         | `queue`, `state` | Gauge: current job count by queue and state (waiting, active, completed, failed, delayed)  |
| `stellar_portfolio_queue_worker_lag`   | `queue`          | Gauge: worker lag ratio = (waiting + delayed) / (active + 1); high values indicate backlog |
| `stellar_portfolio_queue_drain_rate`   | `queue`          | Gauge: ratio of completed to total processed jobs; 1.0 = all jobs succeed, 0.5 = 50% fail  |
| `stellar_portfolio_queue_failure_rate` | `queue`          | Gauge: ratio of failed to total processed jobs; high values indicate systematic failures   |

**Queue Names:**

- `portfolio-check` – Periodic portfolio analysis and rebalance eligibility checks (every 30 min)
- `rebalance` – Rebalancing execution (manual or automatic)
- `analytics-snapshot` – Portfolio snapshot collection for historical analysis (every 60 min)
- `idempotency-cleanup` – Cleanup of stale idempotency keys (every 60 min)

### Queue Health Check Script

For automated operational workflows and CI/CD validation, use the queue health check script:

```bash
node scripts/queue-health-check.mjs
```

**Exit Codes:**

| Code | Status     | Meaning                                                                                    |
| ---- | ---------- | ------------------------------------------------------------------------------------------ |
| 0    | ✓ Healthy  | All queues within normal thresholds                                                        |
| 1    | ⚠ Warning  | At least one queue in warning state (e.g., elevated backlog or lag)                        |
| 2    | ✗ Critical | At least one queue in critical state (e.g., backlog exceeds threshold or all workers dead) |
| 3    | ⚠ Error    | Cannot connect to backend or parse metrics                                                 |

**Configuration via Environment Variables:**

```bash
# Custom backend URL (default: http://localhost:3001)
BACKEND_URL=http://production-backend:3001 node scripts/queue-health-check.mjs

# Custom timeouts and thresholds (default values shown)
QUEUE_CRITICAL_BACKLOG=100 \
QUEUE_WARNING_BACKLOG=50 \
QUEUE_CRITICAL_LAG=10 \
QUEUE_WARNING_LAG=5 \
QUEUE_CRITICAL_FAILURE=0.3 \
QUEUE_WARNING_FAILURE=0.1 \
HEALTH_CHECK_TIMEOUT=10000 \
node scripts/queue-health-check.mjs
```

**Usage in CI/CD:**

```bash
# Fail pipeline if queues are critical
if ! node scripts/queue-health-check.mjs; then
  echo "Queue health check failed (exit code: $?)"
  exit 1
fi
```

**Output:**

The script generates both human-readable console output and machine-parseable exit codes:

```
✗ Queue Health Check Report
Timestamp: 2026-05-30T10:15:00.000Z
Duration: 245ms
Status: CRITICAL
Message: Critical issues detected

Summary:
  Total Queues: 4
  ✓ Healthy: 2
  ⚠ Warnings: 1
  ✗ Critical: 1

Queue Details:

  portfolio-check: healthy
    Metrics:
      Waiting: 0
      Active: 1
      Delayed: 0
      Failed: 0
      Completed: 4521
      Backlog: 0
      Worker Lag: 0.00
      Drain Rate: 100.0%
      Failure Rate: 0.0%

  rebalance: critical
    Metrics:
      Waiting: 85
      Active: 0
      Delayed: 25
      Failed: 12
      Completed: 320
      Backlog: 122
      Worker Lag: inf
      Drain Rate: 96.4%
      Failure Rate: 3.6%
    Issues:
      - Critical backlog: 122 jobs (threshold: 100)
      - No active workers but 85 jobs waiting

Exit code: 2
```

## Real-time Event Flow

The backend currently has two connected real-time paths:

1. **On-chain ingestion path** (`contractEventIndexer`) that syncs Soroban contract events into backend persistence.
2. **WebSocket push path** (`RebalancingService` + `websocket.service.ts`) that broadcasts runtime portfolio/risk events to connected frontend clients.

```mermaid
flowchart LR
    A[Soroban Contract Event<br/>portfolio.created / deposit / rebalanced]
    B[contractEventIndexer.syncOnce<br/>backend/src/services/contractEventIndexer.ts]
    C[(Database: rebalance history + indexer cursor)]
    D[BullMQ Queue<br/>portfolio-check / rebalance workers]
    E[RebalancingService notifyClients<br/>portfolio_update / market_update]
    F[WebSocket server<br/>initRobustWebSocket]
    G[Frontend RebalancerWSClient]
    H[Frontend RealtimeConnectionContext state]

    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
    G --> H
```

### WebSocket Message Schema

Protocol envelope validated in `backend/src/types/websocket.ts`:

- `version: string` (must equal `1.0.0`)
- `type: "PING" | "PONG" | "PRICE_UPDATE" | "REBALANCE_STATUS" | "ERROR"`
- `payload?: unknown`
- `timestamp: number` (milliseconds since epoch; defaults server-side when parsed)

Additional server-sent broadcast message shapes used by `RebalancingService`:

- `type: "portfolio_update"`
  - `portfolioId: string`
  - `event: string` (example: `rebalance_queued`, `rebalance_blocked`, `risk_alert`)
  - `data?: object`
  - `timestamp: string` (ISO datetime)
- `type: "market_update"`
  - `event: string`
  - `data?: object`
  - `timestamp: string` (ISO datetime)

Connection lifecycle messages used in `websocket.service.ts`:

- On connect: `{ "type": "CONNECTION_ACK", "version": "1.0.0", "payload": { "message": "Validation and Monitoring Active", "heartbeatIntervalMs": 30000, "reconnectPolicy": { "maxAttempts": 12, "suggestedBackoffMs": 30000 } } }`
- Client subscribe request: `{ "type": "SUBSCRIBE", "version": "1.0.0", "timestamp": 1680000000000 }`
- Subscribe acknowledgement: `{ "type": "SUBSCRIBED", "version": "1.0.0", "payload": { "heartbeatIntervalMs": 30000, "reconnectPolicy": { "maxAttempts": 12, "suggestedBackoffMs": 30000 }, "subscribed": true } }`
- Heartbeat event: `{ "type": "HEARTBEAT", "version": "1.0.0", "payload": { "serverTime": 1680000000000, "heartbeatIntervalMs": 30000, "reconnectPolicy": { "maxAttempts": 12, "suggestedBackoffMs": 30000 } } }`
- Protocol mismatch / invalid frame: `{ "type": "ERROR", "version": "1.0.0", "payload": "Incompatible version or format. Use v1.0.0" }`
- Ping response: `{ "type": "PONG", "version": "1.0.0" }`

## Structured Logging Schema

The backend uses `pino` to output structured JSON logs. This schema ensures logs are easily searchable and correlatable in Loki or any other log aggregator.

### Base Log Fields

Every log entry automatically includes the following standard fields:

- `level`: The severity of the log (e.g., `info`, `warn`, `error`).
- `time`: ISO 8601 formatted timestamp of when the event occurred.
- `service`: Identifies the source component (always `stellar-portfolio-backend`).
- `environment`: The deployment environment (`development`, `production`, etc.).
- `msg`: The human-readable log message.

### Correlation Keys

To trace a single logical operation across multiple log statements or services, we inject correlation IDs into the log payload.

- `requestId`: A unique identifier for the current HTTP request. It is automatically injected into all logs emitted within the request context via `AsyncLocalStorage`.

If you are logging within a worker or queue context, ensure you include a `jobId` or equivalent correlation key manually when starting the context.

### Audit Logs

Significant system actions (e.g., portfolio creations, configuration changes) are tracked using a dedicated `logAudit` helper. These logs contain:

- `event`: Always set to `"audit"`.
- `action`: A string describing the specific action taken (e.g., `portfolio_created`, `rebalance_triggered`).
- Additional fields specific to the action can be merged into the payload.

### Guardrail outcomes

Circuit breaker, cooldown, and concentration-limit decisions are logged as `[GUARDRAIL] <guardrail> <outcome>`. Each line has a `source`, a `reasonCode`, and diagnostic context. The `outcome` field (`allowed`, `delayed`, or `blocked`) tells operators whether work went ahead, was held back for now, or needs action. See [GUARDRAIL_OUTCOMES.md](GUARDRAIL_OUTCOMES.md) for the reason codes, the cooldown boundary contract, and example queries.

### Export snapshot outcomes

Portfolio exports (the JSON, CSV and PDF snapshots served from the export endpoints and from scheduled exports) log three outcomes under `[EXPORT-SNAPSHOT]`, and each record carries the same correlation id for the whole attempt:

- `Export started` (`info`) — emitted before any lookup, with the format.
- `Export completed` (`info`, `outcome: success`) — `rowsSerialized`, `bytesWritten`, `durationMs` and the `filename` handed to the caller, so one exported version can be lined up with the units it contained.
- `Export rejected` (`warn`, `outcome: rejected`) — `reason` is one of `portfolio_not_found`, `portfolio_lookup_failed`, `history_lookup_failed` or `unsupported_format`. Nothing was written.
- `Export interrupted mid-file` (`error`, `outcome: interrupted`) — a serialization stopped part-way through. `reason` is `serialization_failed` (row serialization threw) or `pdf_stream_failed` (the PDF document stream errored after emitting bytes), and `rowsSerialized` / `bytesWritten` say how far it got before the partial file was discarded.

Every record includes `correlationId` (an `exp_` prefixed UUID, generated per attempt, or passed in by the scheduled export runner so its `[EXPORT-SCHEDULE]` lines line up with the snapshot lines) and `portfolioRef`, a 12-character SHA-256 prefix of the portfolio id. The raw portfolio id and the owner address are never logged, which keeps the records safe to keep and query: `portfolioRef` still groups every export of the same portfolio.

To follow one export end to end in Loki:

```logql
{service="stellar-portfolio-backend"} |= "EXPORT-SNAPSHOT" |= "<correlationId>"
```

To find exports that stopped mid-file today:

```logql
{service="stellar-portfolio-backend"} |= "Export interrupted mid-file"
```

### Redaction

For security and compliance, sensitive fields in log payloads (like passwords, tokens, or PII) are automatically redacted before the log is printed.

---

## Loki Retention & Compaction Policy

### Overview

Log retention is intentional: a deliberate policy keeps operational costs and disk
growth predictable while ensuring that high-value logs (errors, audit trails) are
available long enough for post-incident analysis.

### Retention Tiers

| Log Level / Stream | Retention | Rationale |
|---|---|---|
| `level=error` | **90 days** | Long-tail post-incident investigations; compliance requirements |
| `level=warn`  | **60 days** | Trend analysis and degradation detection |
| `level=info`  | **30 days** (global default) | Normal operational activity; cost-controlled |
| `level=debug` | **14 days** | High-volume, low-signal; short life reduces disk pressure |

These are implemented as `per_stream_retention` rules in
[`deployment/observability/loki/loki-config.yml`](../deployment/observability/loki/loki-config.yml)
and depend on Promtail promoting the `level` label from structured JSON logs.

### Compaction Settings

| Parameter | Value | Purpose |
|---|---|---|
| `compaction_interval` | `10m` | How often the compactor wakes up to compact TSDB blocks |
| `retention_enabled` | `true` | Enables the delete-series sweep after compaction |
| `retention_delete_delay` | `2h` | Grace window — deleted series are soft-removed first |
| `retention_delete_worker_count` | `150` | Parallel deletion threads; tune down on low-core hosts |

### Operational Tradeoffs

| Decision | Tradeoff |
|---|---|
| 90-day error retention | Increases disk usage for high-error deployments; trim if costs are prohibitive |
| 14-day debug retention | Shortens the investigation window for low-level bugs found late |
| 10-min compaction interval | Small CPU overhead; removes retention lag vs. longer intervals |
| `retention_delete_delay: 2h` | Prevents accidental permanent data loss but delays reclamation |
| Filesystem storage | Zero additional infra cost; not suitable for HA / multi-replica Loki |

### How to Verify Retention is Working

Run the included health-check script against a live stack:

```bash
# Against the local Docker Compose stack
./scripts/loki-retention-check.sh http://localhost:3100

# Against a remote Loki endpoint
./scripts/loki-retention-check.sh https://loki.example.com
```

The script checks:

1. Loki `/ready` endpoint returns HTTP 200
2. `compactor.retention_enabled` is `true` in the live config
3. The compactor last completed a cycle within 30 minutes
4. At least one `per_stream_retention` rule is configured
5. Labels are visible via the Loki label API (smoke test)

Exit code `0` means all checks passed; `1` means one or more failed.

### CI Enforcement

The workflow [`.github/workflows/observability-lint.yml`](../.github/workflows/observability-lint.yml)
runs on every PR that touches observability configs and enforces:

- `loki-config.yml` and `promtail-config.yml` are valid YAML
- `compactor.retention_enabled = true` is set
- `limits_config.retention_period` is non-empty
- At least one `per_stream_retention` rule exists
- `LokiCompactorNotRunning` alert rule is present in `alerts.yml`
- The `level` label is extracted by Promtail (required for per-stream retention)
- `scripts/loki-retention-check.sh` passes `shellcheck`

### Alerts

Three new Prometheus alert rules surface Loki health problems:

| Alert | Trigger | Severity |
|---|---|---|
| `LokiCompactorNotRunning` | Compactor stale > 30 min | warning |
| `LokiIngestionRateLimitReached` | Per-stream rate limit exceeded | warning |
| `LokiStorageVolumeHigh` | Loki volume < 20 % free | warning |

### Adjusting Retention

To change a tier, edit the matching rule in
[`deployment/observability/loki/loki-config.yml`](../deployment/observability/loki/loki-config.yml)
under `per_stream_retention`, then redeploy:

```bash
docker compose -f deployment/docker-compose.yml --profile observability up -d loki promtail
```

**Important:** Loki does not back-apply retention changes to already-ingested data
until the next compaction cycle. Allow up to `compaction_interval` (10 minutes) for
the new policy to take effect.

### Emergency: Disk Pressure Runbook

1. Run `./scripts/loki-retention-check.sh` to confirm the compactor is healthy.
2. Check the `LokiStorageVolumeHigh` alert is firing in Alertmanager.
3. If the compactor is stuck, restart the Loki container:
   ```bash
   docker compose -f deployment/docker-compose.yml --profile observability restart loki
   ```
4. To force-reclaim space immediately, reduce a retention tier (e.g. `debug` from
   `336h` to `168h`) and wait one compaction cycle.
5. If disk is critically full, stop new ingestion by scaling Promtail to 0 replicas
   while you resolve the root cause.
