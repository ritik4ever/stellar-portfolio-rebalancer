# Environment Variable Reference

Last verified: 2026-09-29 against commit `717ea953f3a338c35bfdbc73e06eddb95f216273` on `main`.

Canonical reference for `backend/.env.example` and `frontend/.env.example`.
Defaults below are the values the process uses when a variable is unset. A value written in an example file overrides that fallback after you copy the file.
Variables marked **⚠️ SECRET** must never be committed, logged, or exposed in client bundles.

## Contents

- [Quick Start](#quick-start)
- [Secret Rotation Guide](#secret-rotation-guide)
- [Backend Variables](#backend-variables)
  - [Core](#core)
  - [Database](#database)
  - [Stellar & Soroban](#stellar--soroban)
  - [Price Feed](#price-feed)
  - [Auto-Rebalancer](#auto-rebalancer)
  - [API Rate Limiting](#api-rate-limiting)
  - [Redis](#redis)
  - [Risk Controls](#risk-controls)
  - [Security & Auth](#security--auth)
  - [Notifications](#notifications)
  - [Observability](#observability)
  - [Analytics & Snapshots](#analytics--snapshots)
  - [Demo Mode](#demo-mode)
  - [Feature Flags](#feature-flags)
- [Frontend Variables](#frontend-variables)
  - [Frontend Core](#frontend-core)
  - [Frontend Observability](#frontend-observability)
  - [Frontend Analytics](#frontend-analytics)
  - [Frontend Legacy / Compatibility](#frontend-legacy--compatibility)
- [Validation](#validation)

---

## Quick Start

1. `cp backend/.env.example backend/.env`
2. `cp frontend/.env.example frontend/.env`
3. Set every **Yes** or **Conditional** entry in `backend/.env`.
4. Store all ⚠️ SECRET values in a secrets manager (Vault, AWS Secrets Manager, 1Password, etc.) — never commit real values.

### Worked example: local API on port 3001

This is the common local case: copy the example files, start the backend, and confirm the process is listening. The values below are the ones already written in `backend/.env.example` and `frontend/.env.example`. They satisfy startup validation. They are placeholders, not a funded account, so Horizon and Soroban calls will fail until you replace the contract address and signer.

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

The copied backend file includes:

```bash
NODE_ENV=development
PORT=3001
STELLAR_NETWORK=testnet
STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org
STELLAR_CONTRACT_ADDRESS=CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
STELLAR_REBALANCE_SECRET=SBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB
ENABLE_AUTO_REBALANCER=false
```

The copied frontend file includes:

```bash
VITE_API_URL=http://localhost:3001
```

Start the API from `backend/` (`npm run dev`). With Redis not running, startup still binds the HTTP port. The log line for a successful bind is JSON and contains:

```text
"msg":"[SERVER] Listening on port 3001"
```

The same log includes `"autoRebalancer":"disabled (non-production)"` because `NODE_ENV` is `development` and `ENABLE_AUTO_REBALANCER` is not `true`. It also includes this warning:

```text
[STARTUP] Redis unreachable — BullMQ workers, scheduled jobs, and distributed rate limiting are inactive. In-memory rate limiting is active as a single-instance fallback. Set REDIS_URL (default: redis://localhost:6379) and restart to enable the full queue subsystem.
```

Check the process:

```bash
curl -i http://localhost:3001/health
```

Expected response:

```text
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8

ok
```

`GET /health` does not call Horizon, Soroban, or Redis. A body other than `ok`, or any status other than 200, means the server on port 3001 is not this API.

---

## Secret Rotation Guide

### `STELLAR_REBALANCE_SECRET` / `STELLAR_SECRET_KEY`

1. Generate a new Stellar keypair using the [Stellar Lab](https://laboratory.stellar.org) or `stellar keypair generate`.
2. Fund the new account (testnet: Friendbot; mainnet: transfer XLM).
3. Update `STELLAR_REBALANCE_SECRET` in your secrets manager and in `backend/.env`.
4. Restart the backend. The old key is immediately inactive — no grace period is needed because it is used only for signing, not for token verification.
5. Remove the old key from any multi-sig setups and un-fund it if no longer needed.

### `JWT_SECRET`

1. Generate a new 256-bit random value: `openssl rand -base64 32`.
2. Set `JWT_PREVIOUS_SECRET` to the current value of `JWT_SECRET`.
3. Set `JWT_PREVIOUS_SECRET_GRACE_UNTIL` to an ISO 8601 timestamp 15 minutes in the future — long enough for active sessions to refresh.
4. Set `JWT_SECRET` to the new value.
5. Deploy. Both secrets are accepted until the grace period expires.
6. After the grace period, clear `JWT_PREVIOUS_SECRET` and `JWT_PREVIOUS_SECRET_GRACE_UNTIL`.

### `SMTP_PASS`

1. Revoke the old app password in your email provider's security settings.
2. Generate a new app-specific password (Gmail: **Account → Security → App Passwords**).
3. Update `SMTP_PASS` in your secrets manager and redeploy.

### `PGPASSWORD` / `DATABASE_URL`

1. When using AWS Secrets Manager automatic rotation (`secret_rotation_days`), RDS master and application credentials rotate on a scheduled basis.
2. For manual rotations, rotate the password via your Postgres provider (RDS, Neon, Supabase, etc.) or with `ALTER USER`, and update the value in your secrets manager.
3. The backend `CredentialManager` reads credentials dynamically and automatically refreshes the connection pool across rotation events without manual intervention.
4. Drop or disable the old credential after verification.
5. For step-by-step verification and rollback instructions, see [OPERATIONS.md#database-and-redis-credential-rotation-aws-secrets-manager](OPERATIONS.md#database-and-redis-credential-rotation-aws-secrets-manager).

### `REDIS_URL` / `REDIS_AUTH_TOKEN`

1. Rotate the AUTH token via AWS Secrets Manager or your Redis/ElastiCache provider (`secret_rotation_days`).
2. The backend dynamically re-reads `REDIS_AUTH_TOKEN` (or AWS Secrets Manager secret) and refreshes Redis client connections automatically across rotation events without manual intervention.
3. For step-by-step verification and rollback instructions, see [OPERATIONS.md#database-and-redis-credential-rotation-aws-secrets-manager](OPERATIONS.md#database-and-redis-credential-rotation-aws-secrets-manager).

### `WEBHOOK_SIGNING_SECRET`

1. Generate a new secret: `openssl rand -base64 32`.
2. Notify upstream webhook consumers to prepare for the new signing key.
3. Update the value in your secrets manager and deploy.
4. Old signatures from in-flight webhooks will be rejected immediately — coordinate a brief maintenance window if needed.

### `COINGECKO_API_KEY` / `VITE_COINGECKO_API_KEY`

1. Log in to the CoinGecko Developer Portal and generate a new API key.
2. Update the value in your secrets manager and redeploy.
3. Revoke the old key in the CoinGecko dashboard.

> `VITE_COINGECKO_API_KEY` is bundled into the browser build. Rotate immediately if the value is discovered in a public bundle, and prefer backend-side key management going forward.

### `NEW_RELIC_LICENSE_KEY`

1. Create a new ingest key under **New Relic → Account Settings → API Keys**.
2. Update the value in your secrets manager and redeploy.
3. Revoke the old key in the New Relic console.

### `SENTRY_DSN` / `VITE_SENTRY_DSN`

Sentry DSNs are project-scoped and do not grant account access, but they can be abused to inject noise events.

1. Rotate the DSN under **Sentry → Project Settings → Client Keys → Revoke**.
2. Update both `SENTRY_DSN` (backend) and `VITE_SENTRY_DSN` (frontend) in your secrets manager and redeploy.

---

## Backend Variables

### Core

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `NODE_ENV` | No | `development` | Runtime mode controlling startup validation, logging behavior, and feature gating. | `production` | |
| `PORT` | No | `3001` | HTTP API listen port. | `3001` | |
| `STELLAR_NETWORK` | No | `testnet` | Selects `testnet` or `mainnet` defaults for Horizon and Soroban RPC. | `mainnet` | |
| `CORS_ORIGINS` | No | _(empty)_ | Comma-separated browser origins allowed to call the API. When unset, non-production reflects any `Origin` and production rejects every cross-origin request. `backend/.env.example` sets `http://localhost:3000,http://localhost:5173,http://127.0.0.1:3000`. | `https://app.example.com` | Restrict to your exact production domain in production. A `*` entry is ignored in production. |
| `LOG_LEVEL` | No | `debug` outside production, `info` in production | Application log verbosity (`backend/src/utils/logger.ts`). | `warn` | |
| `LOG_PRETTY` | No | _(unread)_ | Present in `backend/.env.example`. The API logger always emits JSON lines and does not read this variable. | `true` | |
| `LOG_DEPLOYMENT_ENV` | No | `NODE_ENV`, then `development` | Deployment-tier label included in log records and telemetry. Unset falls back to `NODE_ENV`, then `development`. The example file sets `local`. | `production` | |
| `ENABLE_API_LOGGING` | No | _(unread)_ | Present in `backend/.env.example`. Backend source does not read this variable. | `false` | |
| `ENABLE_API_DOCS` | No | `true` outside production, `false` in production | Exposes Swagger UI at `/api/docs` when the value is the string `true`. `/api-docs` is mounted regardless. | `true` | |
| `DEBUG_PRICE_FEEDS` | No | _(unread)_ | Present in `backend/.env.example`. Backend source does not read this variable. | `true` | |
| `WS_PORT` | No | _(unread by the API)_ | The API attaches WebSockets to the HTTP server on `PORT`. Only `scripts/chaos/ws-portfolio-feed-load.mjs` reads `WS_PORT` (fallback `3001`). | `3001` | |
| `WS_HEARTBEAT_INTERVAL` | No | _(unread)_ | Present in `backend/.env.example`. The frontend heartbeat is the constant `WS_HEARTBEAT_INTERVAL_MS` (`30000`) in `frontend/src/constants/wsProtocol.ts`, not this variable. | `30000` | |
| `CI` | No | _(empty)_ | CI environment marker used by scripts and validation checks. | `true` | |

### Database

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `DATABASE_URL` | No | _(empty)_ | PostgreSQL connection URI. When set, takes priority over discrete `PG*` vars. Falls back to SQLite when unset. | `postgresql://user:pass@localhost:5432/stellar_portfolio` | ⚠️ SECRET — contains credentials. Use a secrets manager; never commit. See [rotation guide](#pgpassword--database_url). |
| `PGHOST` | No | _(empty)_ | PostgreSQL host for discrete connection mode. | `db.example.com` | |
| `PGPORT` | No | `5432` | PostgreSQL port. | `5432` | |
| `PGUSER` | No | _(empty)_ | PostgreSQL username. | `stellar_app` | |
| `PGPASSWORD` | No | _(empty)_ | PostgreSQL password. | _(use secrets manager)_ | ⚠️ SECRET — rotate via your Postgres provider. See [rotation guide](#pgpassword--database_url). |
| `PGDATABASE` | No | _(empty)_ | PostgreSQL database name. | `stellar_portfolio` | |
| `DB_POOL_SIZE` | No | `10` | Maximum number of connections in the PostgreSQL pool. | `20` | |
| `DB_PATH` | No | `./data/portfolio.db` | SQLite database file path used when no PostgreSQL connection is configured. | `./data/portfolio.db` | |

### Stellar & Soroban

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `STELLAR_HORIZON_URL` | Yes | — | Horizon REST endpoint used for all Stellar chain reads. | `https://horizon-testnet.stellar.org` | |
| `STELLAR_CONTRACT_ADDRESS` | Yes | — | Soroban contract ID (`C...`) for portfolio operations. | `CAAAA...AAAA` | |
| `CONTRACT_ADDRESS` | No | _(empty)_ | Alias for `STELLAR_CONTRACT_ADDRESS`. Must match if both are set. | `CAAAA...AAAA` | |
| `STELLAR_REBALANCE_SECRET` | Conditional | — | Stellar secret key (`S...`) used to sign backend-initiated rebalances. Required unless both `DEMO_MODE` and `ALLOW_DEMO_BALANCE_FALLBACK` are enabled. `STELLAR_SECRET_KEY` is accepted as an alias. | _(use secrets manager)_ | ⚠️ SECRET — never log or expose. See [rotation guide](#stellar_rebalance_secret--stellar_secret_key). |
| `STELLAR_SECRET_KEY` | No | _(empty)_ | Alias for `STELLAR_REBALANCE_SECRET`. | _(use secrets manager)_ | ⚠️ SECRET |
| `REBALANCE_ALLOW_SIGNER_MISMATCH` | No | `false` | Allows the backend signer to differ from the portfolio owner during execution. | `false` | |
| `STELLAR_ASSET_ISSUERS` | No | bundled map | JSON object mapping asset symbol to issuer public key for pricing and rebalance logic. | `{"USDC":"GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"}` | |
| `SOROBAN_RPC_URL` | No | testnet `https://soroban-testnet.stellar.org`; mainnet `https://soroban-rpc.mainnet.stellar.gateway.fm` | Soroban RPC endpoint. `SOROBAN_RPC_URLS` (comma-separated) is preferred when set; this variable is the single-URL fallback. `STELLAR_RPC_URL` is the next alias. | `https://soroban-testnet.stellar.org` | |
| `STELLAR_RPC_URL` | No | _(empty)_ | Backward-compatible alias for `SOROBAN_RPC_URL`. | `https://soroban-testnet.stellar.org` | |
| `SOROBAN_EVENT_INDEXER_INTERVAL_MS` | No | `15000` | Poll interval for on-chain contract event sync (ms). | `15000` | |
| `SOROBAN_EVENT_INDEXER_LIMIT` | No | `100` | Maximum events fetched per RPC page. | `100` | |
| `SOROBAN_EVENT_INDEXER_BOOTSTRAP_WINDOW` | No | `500` | Ledger lookback window used on first sync when no cursor exists. | `500` | |
| `SOROBAN_EVENT_INDEXER_MAX_PAGES` | No | `10` | Maximum RPC pages consumed per sync cycle. | `10` | |
| `CONTRACT_EVENT_SCHEMA_VERSION` | No | `2` | Expected contract event schema version. Mismatches block indexing at startup. | `2` | |

### Price Feed

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `COINGECKO_API_KEY` | No | _(empty)_ | CoinGecko API key for production-grade rate limits. | _(use secrets manager)_ | ⚠️ SECRET — rotate via CoinGecko dashboard. See [rotation guide](#coingecko_api_key--vite_coingecko_api_key). |
| `COINGECKO_BASE_URL` | No | _(empty)_ | Override for the price-feed base URL. Checked only when `REFLECTOR_SERVICE_URL` is unset. When both are empty, the service uses `https://pro-api.coingecko.com/api/v3` if `COINGECKO_API_KEY` is set, otherwise `https://api.coingecko.com/api/v3`. | `https://pro-api.coingecko.com/api/v3` | |
| `COINGECKO_FALLBACK_CACHE_TTL_MS` | No | `30000` | TTL for the CoinGecko fallback price cache only (ms). | `30000` | |
| `COINGECKO_FREE_TIER_PER_MINUTE` | No | `30` | CoinGecko Demo free-tier ceiling; `/api/v1/prices` allows two thirds of this per minute. | `30` | |
| `REFLECTOR_API_URL` | No | _(empty)_ | Reflector oracle API base URL used as an off-chain price fallback. | `https://api.reflector.network` | |
| `REFLECTOR_ADDRESS` | No | _(empty)_ | Listed in `backend/.env.example` and passed through `deployment/docker-compose.yml`. Backend and frontend source do not read this name; the contract stores the Reflector address on chain. The frontend legacy name is `VITE_REFLECTOR_ADDRESS`. | `CABC...` | |
| `REFLECTOR_SERVICE_URL` | No | _(empty)_ | Off-chain service URL for Reflector oracle. | `https://reflector.example.com` | |
| `PRICE_CACHE_DURATION` | No | _(unread)_ | Present in `backend/.env.example`. The price service does not read it. Cache TTL is hardcoded: `300000` ms outside production and `600000` ms in production (`backend/src/services/reflector.ts`). Startup summary cache duration is the separate, undocumented `CACHE_DURATION_MS` (fallback `30000`). | `300000` | |
| `MIN_REQUEST_INTERVAL` | No | _(unread)_ | Present in `backend/.env.example`. The price service hardcodes `90000` ms and does not read this variable. Startup config reads the separate `MIN_REQUEST_INTERVAL_MS` (fallback `1000`). | `90000` | |

### Public Status

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `PUBLIC_STATUS_CACHE_TTL_MS` | No | `15000` | Cache TTL for the public `/api/v1/status` oracle and DEX connectivity report (ms). `0` disables caching. | `15000` | |
| `PUBLIC_STATUS_DEX_FROM_ASSET` | No | `XLM` | Asset sold by the Stellar DEX connectivity probe on the public status page. | `XLM` | |
| `PUBLIC_STATUS_DEX_TO_ASSET` | No | `USDC` | Asset bought by the Stellar DEX connectivity probe on the public status page. | `USDC` | |

### Auto-Rebalancer

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `ENABLE_AUTO_REBALANCER` | No | `false` outside production | Enables queue-backed automatic rebalance scheduling when set to the string `true`. In `NODE_ENV=production` the scheduler is enabled even when this variable is unset or `false`. | `true` | |
| `AUTO_REBALANCE_DRY_RUN` | No | `false` | Computes and reports scheduled rebalance plans without submitting on-chain transactions. A portfolio's `strategyConfig.dryRun` value overrides this global setting. | `true` | |
| `AUTO_REBALANCE_CHECK_INTERVAL` | No | `3600000` | How often the auto-rebalancer checks all portfolios (ms). | `3600000` | |
| `MIN_REBALANCE_INTERVAL` | No | `86400000` | Minimum time between successful rebalances per portfolio (ms). | `86400000` | |
| `MAX_AUTO_REBALANCES_PER_DAY` | No | `3` | Daily cap for automatic rebalances per portfolio. | `3` | |

### API Rate Limiting

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Global sliding window for request rate limits (ms). | `60000` | |
| `RATE_LIMIT_MAX` | No | `100` | Maximum requests allowed per global window. | `100` | |
| `RATE_LIMIT_WRITE_MAX` | No | `10` | Maximum write requests (POST/PUT/DELETE) per window. | `10` | |
| `RATE_LIMIT_AUTH_MAX` | No | `5` | Maximum auth requests per window. | `5` | |
| `RATE_LIMIT_CRITICAL_MAX` | No | `3` | Maximum critical-operation requests per window. | `3` | |
| `RATE_LIMIT_BURST_WINDOW_MS` | No | `10000` | Burst-protection window size (ms). | `10000` | |
| `RATE_LIMIT_BURST_MAX` | No | `20` | Maximum requests in the burst window. | `20` | |
| `RATE_LIMIT_WRITE_BURST_MAX` | No | `3` | Maximum write requests in the burst window. | `3` | |
| `RATE_LIMIT_NEAR_LIMIT_RATIO` | No | `0.8` | Fraction of the limit at which an identifier is flagged `near-limit` on the admin rate-limit dashboard. | `0.8` | |
| `API_RATE_LIMIT_WINDOW` | No | `900000` | Security-middleware rate-limit window (ms). | `900000` | |
| `API_RATE_LIMIT_MAX_REQUESTS` | No | `100` | Security-middleware max requests per window. | `100` | |

### Redis

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `REDIS_URL` | No | `redis://localhost:6379` | Redis connection URL for BullMQ queues and workers. | `redis://localhost:6379` | ⚠️ SECRET if your Redis instance requires a password (`redis://:password@host:port`). |
| `REDIS_HOST` | No | `localhost` | Discrete Redis host. | `localhost` | |
| `REDIS_READER_HOST` | No | _(empty)_ | ElastiCache replication-group **reader** endpoint (`host:port`) for read-only traffic. Falls back to `REDIS_HOST` when unset. | _(empty)_ | |
| `REDIS_TLS` | No | `false` | Use the `rediss://` (TLS) scheme. Enable when the ElastiCache replication group has encryption in transit enabled. | `true` | |
| `USE_MEMORY_CACHE` | No | `false` | Enables an in-memory portfolio cache as an alternative to Redis for specific paths. | `false` | |
| `QUEUE_BACKLOG_READY_THRESHOLD` | No | `500` | Readiness gate: when the BullMQ `waiting + delayed` depth exceeds this value the instance reports not-ready, so orchestrators route traffic away before the backlog becomes customer-visible. | `500` | |

### Worker Supervisor

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `WORKER_SUPERVISOR_ENABLED` | No | `true` | Enables the heartbeat supervisor that automatically restarts workers which stop sending heartbeats. Set to `false` to only log missed heartbeats. | `true` | |
| `WORKER_SUPERVISOR_INTERVAL_MS` | No | `30000` | How often the supervisor sweeps persisted worker heartbeats (ms). | `30000` | |
| `WORKER_SUPERVISOR_MISSED_HEARTBEATS` | No | `3` | Consecutive missed heartbeats tolerated before a supervised restart is triggered. | `3` | |
| `WORKER_SUPERVISOR_MAX_RESTARTS` | No | `3` | Maximum supervised restarts per worker inside the restart window; further attempts are blocked until the window slides to keep crash loops from exhausting resources. | `3` | |
| `WORKER_SUPERVISOR_RESTART_WINDOW_MS` | No | `300000` | Sliding window (ms) used to count supervised restarts per worker. | `300000` | |

### Risk Controls

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `VOLATILITY_THRESHOLD` | No | `15` | Portfolio drift/volatility percentage that triggers a safety check. | `15` | |
| `PRICE_DATA_MAX_AGE` | No | `600` | Maximum accepted age for market data before it is considered stale (seconds). | `600` | |
| `REBALANCE_COOLDOWN_HOURS` | No | `1` | Minimum hours between rebalance actions for a portfolio. | `1` | |
| `MAX_SINGLE_ASSET_CONCENTRATION` | No | `80` | Maximum percentage any single asset may represent in a portfolio. | `80` | |
| `MAX_TRADE_SIZE_PERCENTAGE` | No | `25` | Maximum trade size as a percentage of total portfolio value. | `25` | |
| `MIN_TRADE_SIZE_USD` | No | `10` | Minimum trade size in USD below which a trade is skipped. | `10` | |
| `REBALANCE_MAX_TRADE_SLIPPAGE_BPS` | No | `100` | Per-trade slippage cap (basis points). | `100` | |
| `REBALANCE_MAX_TOTAL_SLIPPAGE_BPS` | No | `250` | Total slippage cap across the full rebalance (basis points). | `250` | |
| `REBALANCE_MAX_SPREAD_BPS` | No | `120` | Maximum bid/ask spread allowed during execution (basis points). | `120` | |
| `REBALANCE_MIN_LIQUIDITY_COVERAGE` | No | `1.0` | Required liquidity coverage multiplier before a trade proceeds. | `1.0` | |
| `REBALANCE_ALLOW_PARTIAL_FILL` | No | `true` | Allows partial order fills when a full fill is unavailable. | `true` | |
| `REBALANCE_ROLLBACK_ON_FAILURE` | No | `true` | Attempts to roll back all changes if execution fails mid-flow. | `true` | |
| `REBALANCE_LOCK_TTL_MS` | No | `300000` | Time-to-live for rebalancing concurrency locks (ms). Valid range: 1000–1800000. | `600000` | |
| `REBALANCE_LOCK_WAIT_WARN_MS` | No | `1000` | Wait-time threshold (ms) after which a slow per-portfolio advisory-lock acquisition logs a warning (possible stuck lock or saturated DB pool). Valid range: 0–60000. | `2000` | |
| `RISK_VOLATILITY_HIGH` | No | `10` | Volatility percentage threshold for high-risk classification. | `10` | |
| `RISK_VOLATILITY_CRITICAL` | No | `15` | Volatility percentage threshold for critical-risk classification. | `15` | |
| `RISK_CONCENTRATION_HIGH` | No | `60` | Concentration percentage threshold for high-risk classification. | `60` | |
| `RISK_CONCENTRATION_CRITICAL` | No | `80` | Concentration percentage threshold for critical-risk classification. | `80` | |
| `RISK_LIQUIDITY_LOW` | No | `1000` | USD liquidity level below which a low-liquidity warning is issued. | `1000` | |
| `RISK_LIQUIDITY_CRITICAL` | No | `500` | USD liquidity level below which a critical alert is issued. | `500` | |
| `RISK_AUTOPAUSE_VAR95` | No | `0.12` | VaR95 threshold that triggers an automatic rebalance pause. | `0.12` | |
| `RISK_AUTOPAUSE_CVAR95` | No | `0.16` | CVaR95 threshold that triggers an automatic rebalance pause. | `0.16` | |
| `RISK_AUTOPAUSE_DURATION_MS` | No | `86400000` | Duration (ms) of an automatic risk-triggered rebalance pause. | `86400000` | |

### Security & Auth

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `JWT_SECRET` | Conditional | _(empty)_ | JWT signing secret. Must be ≥ 32 characters to enable auth. Auth is disabled when empty. | _(use secrets manager)_ | ⚠️ SECRET — rotate using the grace-period flow. See [rotation guide](#jwt_secret). |
| `JWT_PREVIOUS_SECRET` | No | _(empty)_ | Previous JWT secret accepted during key rotation grace period. | _(use secrets manager)_ | ⚠️ SECRET — clear after grace period expires. |
| `JWT_PREVIOUS_SECRET_GRACE_UNTIL` | No | _(empty)_ | ISO 8601 timestamp until which `JWT_PREVIOUS_SECRET` remains valid. | `2026-07-01T12:00:00Z` | |
| `JWT_ACCESS_EXPIRY_SEC` | No | `900` | Access token TTL (seconds). | `900` | |
| `JWT_REFRESH_EXPIRY_SEC` | No | `604800` | Refresh token TTL (seconds). | `604800` | |
| `TOKEN_REVOCATION_MAX_ATTEMPTS` | No | `3` | Tries per write or read of a revocation mark, including the first (1–5). `1` disables retries. Always once in background passes, and for a Redis read that Postgres can answer instead. See [refresh token rotation](../backend/docs/refresh-token-rotation.md#revocation-marks). | `3` | |
| `TOKEN_REVOCATION_RETRY_BASE_DELAY_MS` | No | `100` | Wait before the first retry (ms, 0–500). Doubles on each further retry. | `100` | |
| `TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS` | No | `500` | How long one Redis command or Postgres query may take before it counts as failed (ms, 10–2000). Waiting for a free Postgres connection is not included and can add up to 5 seconds. | `500` | |
| `TOKEN_REVOCATION_REDIS_RECHECK_MS` | No | `30000` | Minimum time between background attempts to reach Redis again or resend held marks (ms, 10–3600000). Resending does not wait when Redis reconnects, or while more than `TOKEN_REVOCATION_MAX_HELD` are held. | `30000` | |
| `TOKEN_REVOCATION_MAX_HELD` | No | `10000` | Marks to hold in memory (1–1000000). Each is held until Redis and Postgres both have it, or until it expires. Over the limit, only marks Postgres has are dropped, so without Postgres there is no limit. | `10000` | |
| `WEBHOOK_SIGNING_SECRET` | No | _(empty)_ | Secret used to sign outbound webhook payloads and verify inbound callbacks. | _(use secrets manager)_ | ⚠️ SECRET — notify webhook consumers before rotating. See [rotation guide](#webhook_signing_secret). |
| `REQUEST_TIMEOUT` | No | `30000` | Timeout for outbound and internal requests (ms). | `30000` | |
| `ENABLE_REQUEST_VALIDATION` | No | `true` | Enables request payload schema validation. | `true` | |
| `ADMIN_PUBLIC_KEYS` | No | _(empty)_ | Comma-separated Stellar public keys allowed to access privileged admin routes. | `GABC...XYZ,GDEF...UVW` | Restrict to known admin accounts only; audit this list on each rotation. |
| `METRICS_ALLOWLIST` | No | _(empty)_ | Comma-separated IPs/CIDRs permitted to read `/metrics` outside development/test. | `10.0.0.0/8` | |

### Notifications

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `SMTP_HOST` | No | `smtp.gmail.com` | SMTP server hostname for outbound email. | `smtp.mailgun.org` | |
| `SMTP_PORT` | No | `587` | SMTP port. | `587` | |
| `SMTP_SECURE` | No | `false` | Enables TLS-on-connect (implicit TLS). Use `false` for STARTTLS on port 587. | `false` | |
| `SMTP_USER` | No | `your-email@gmail.com` | SMTP login username. | `alerts@example.com` | |
| `SMTP_PASS` | No | _(empty)_ | SMTP password or Gmail App Password. | _(use secrets manager)_ | ⚠️ SECRET — use an app-specific password, never your account password. See [rotation guide](#smtp_pass). |
| `SMTP_FROM` | No | `noreply@stellarportfolio.com` | Default sender address for outbound notification email. | `noreply@example.com` | |
| `WEBHOOK_TIMEOUT` | No | `5000` | Outbound webhook request timeout (ms). | `5000` | |
| `WEBHOOK_RETRY_COUNT` | No | `1` | Webhook retries after the first failure. Total attempts = `1 + this value`. | `1` | |
| `WEBHOOK_RETRY_DELAY` | No | `1000` | Initial backoff before the first webhook retry (ms). | `1000` | |
| `WEBHOOK_MAX_BACKOFF_MS` | No | `60000` | Exponential backoff ceiling for webhook retries (ms). | `60000` | |
| `WEBHOOK_BACKOFF_MULTIPLIER` | No | `2` | Exponential multiplier for webhook retry delays. Must be ≥ 1. | `2` | |
| `EMAIL_MAX_ATTEMPTS` | No | `3` | Total email delivery attempts including the first try. | `3` | |
| `EMAIL_INITIAL_BACKOFF_MS` | No | `1000` | Initial backoff before the first email retry (ms). | `1000` | |
| `EMAIL_MAX_BACKOFF_MS` | No | `30000` | Exponential backoff ceiling for email retries (ms). | `30000` | |
| `EMAIL_BACKOFF_MULTIPLIER` | No | `2` | Exponential multiplier for email retry delays. Must be ≥ 1. | `2` | |
| `NOTIFICATION_RATE_LIMIT_PER_HOUR` | No | `10` | Maximum notifications sent per user per hour. | `10` | |
| `TWILIO_ACCOUNT_SID` | No | _(empty)_ | Twilio account SID used to send SMS notifications. | _(see Twilio console)_ | ⚠️ SECRET — rotate via Twilio console. |
| `TWILIO_AUTH_TOKEN` | No | _(empty)_ | Twilio auth token. | _(use secrets manager)_ | ⚠️ SECRET — rotate via Twilio console. |
| `TWILIO_FROM_NUMBER` | No | _(empty)_ | Twilio sender phone number for outbound SMS. | `+15551234567` | |

### Observability

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `OTEL_ENABLED` | No | `false` | Enables OpenTelemetry tracing. | `true` | |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | `http://localhost:4318/v1/traces` | OpenTelemetry OTLP exporter endpoint (`backend/src/observability/tracing.ts`). | `http://localhost:4318/v1/traces` | |
| `OTEL_SERVICE_NAME` | No | `stellar-portfolio-backend` | OpenTelemetry service name. | `stellar-portfolio-backend` | |
| `SENTRY_ENABLED` | No | `false` | Enables the backend Sentry integration. | `true` | |
| `SENTRY_DSN` | No | _(empty)_ | Sentry project DSN for error and performance reporting. | _(see Sentry dashboard)_ | ⚠️ SECRET — if exposed publicly, rotate via Sentry project settings. See [rotation guide](#sentry_dsn--vite_sentry_dsn). |
| `SENTRY_ENVIRONMENT` | No | `development` | Sentry environment tag. Set to the deployed tier, not the local shell mode. | `production` | |
| `SENTRY_RELEASE` | No | _(empty)_ | Sentry release identifier. Use the full git SHA for deployed builds. | `abc1234def5678` | |
| `SENTRY_TRACES_SAMPLE_RATE` | No | `0.2` | Fraction of transactions sent to Sentry as traces (0–1). | `0.05` | |
| `SENTRY_PROFILES_SAMPLE_RATE` | No | `0.1` | Fraction of traces that include profiling data (0–1). | `0.05` | |
| `NEW_RELIC_ENABLED` | No | `false` | Enables the New Relic APM integration. | `true` | |
| `NEW_RELIC_APP_NAME` | No | `stellar-portfolio-backend` | New Relic application name shown in the console. | `stellar-portfolio-production` | |
| `NEW_RELIC_LICENSE_KEY` | No | _(empty)_ | New Relic ingest license key. | _(use secrets manager)_ | ⚠️ SECRET — rotate via New Relic console. See [rotation guide](#new_relic_license_key). |
| `NEW_RELIC_DISTRIBUTED_TRACING_ENABLED` | No | `true` | Enables distributed tracing in New Relic. | `true` | |
| `NEW_RELIC_LOG` | No | `stdout` | New Relic agent log output destination. | `stdout` | |
| `METRICS_ENABLED` | No | `true` | Exposes a Prometheus-compatible `/metrics` endpoint. | `true` | |
| `METRICS_PREFIX` | No | `stellar_portfolio_` | Prefix applied to all emitted metric names. | `stellar_portfolio_` | |
| `METRICS_DEFAULT_LABELS_SERVICE` | No | `stellar-portfolio-backend` | Default service label attached to all emitted metrics. | `stellar-portfolio-backend` | |
| `ALERT_CONTACT` | No | `platform-oncall` | Alert-routing metadata label for operations tooling. | `platform-oncall` | |
| `MONITORING_SLACK_WEBHOOK_URL` | No | _(empty)_ | Slack incoming webhook URL for operational alerts. | _(use secrets manager)_ | ⚠️ SECRET — rotate via Slack app settings. |
| `PAGERDUTY_ROUTING_KEY` | No | _(empty)_ | PagerDuty Events API v2 routing key for operational alerts. | _(use secrets manager)_ | ⚠️ SECRET — rotate via PagerDuty service settings. |
| `IDEMPOTENCY_CLEANUP_EXPECTED_INTERVAL_MS` | No | `3600000` | Expected interval between idempotency cleanup worker runs, used to detect missed runs. | `3600000` | |
| `IDEMPOTENCY_CLEANUP_FAILURE_ALERT_THRESHOLD` | No | `3` | Consecutive idempotency cleanup failures before alerting. | `3` | |
| `READINESS_CACHE_TTL_MS` | No | `2000` | Cache TTL for the `/readiness` health endpoint (ms). | `2000` | |

### Analytics & Snapshots

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `ANALYTICS_SNAPSHOT_INTERVAL` | No | `300000` | Interval between background portfolio snapshot jobs (ms). | `300000` | |
| `MAX_SNAPSHOTS_PER_PORTFOLIO` | No | `1000` | Maximum analytics snapshots retained per portfolio before pruning. | `1000` | |
| `ANALYTICS_COMPACTION_CUTOFF_DAYS` | No | `90` | Retention window for analytics snapshots before pruning (days). Valid range: 1–3650. Must be >= `ANALYTICS_COMPACTION_RECENT_DAYS`; if violated, both settings fall back to their defaults (90 and 7). | `90` | |
| `ANALYTICS_COMPACTION_RECENT_DAYS` | No | `7` | Days of raw high-frequency snapshots to retain before daily rollup (days). Valid range: 1–365. Must be <= `ANALYTICS_COMPACTION_CUTOFF_DAYS`; if violated, both settings fall back to their defaults (90 and 7). | `7` | |
| `CONSENT_AUDIT_RETENTION_DAYS` | No | `365` | Retention period for consent audit log records (days). | `365` | |

### Demo Mode

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `DEMO_MODE` | No | `true` outside production, `false` in production | Enables local demo portfolio flows. Startup refuses to boot when this is true in production. | `false` | |
| `ALLOW_FALLBACK_PRICES` | No | `true` outside production, `false` in production | Uses fallback price data when the primary feed fails. | `false` | |
| `ALLOW_MOCK_PRICE_HISTORY` | No | follows `DEMO_MODE` | Allows generated historical price data. When unset, matches `DEMO_MODE`. | `false` | |
| `PRICE_HISTORY_BACKFILL_DAYS` | No | `90` | Days of price history backfilled when a new asset is added. Valid range: 1–365. | `45` | |
| `ALLOW_PUBLIC_USER_PORTFOLIOS_IN_DEMO` | No | `false` | Allows anonymous portfolio listing by user address in demo mode. | `false` | |
| `ENABLE_DEBUG_ROUTES` | No | `false` | Enables debug/test route groups. The code fallback is `false` in every environment. `backend/.env.example` sets `true`, so a copied example file turns the routes on until you change it. | `false` | ⚠️ Exposes internal test routes and can leak stack traces — the highest-risk flag in this section. |
| `ALLOW_DEMO_BALANCE_FALLBACK` | No | follows `DEMO_MODE` | Uses demo balances when a live on-chain balance fetch fails. When unset, matches `DEMO_MODE`. Together with `DEMO_MODE`, this is what makes `STELLAR_REBALANCE_SECRET` optional. | `false` | |
| `ENABLE_DEMO_DB_SEED` | No | follows `DEMO_MODE` | Seeds demo data into the local database at startup. When unset, matches `DEMO_MODE`. | `false` | |
| `DEMO_INITIAL_BALANCE` | No | `10000` | Starting USD value assigned to demo portfolios. | `10000` | |
| `MOCK_EXTERNAL_APIS` | No | `false` | Mocks all outbound provider calls. For test and CI use only. | `false` | |

### Feature Flags

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `FEATURE_FLAGS_FILE` | No | _(empty)_ | Path to a local JSON file containing feature flag overrides for staging. | `./feature-flags.json` | |

`getFeatureFlags()` also reads these names, which are not in `backend/.env.example` and therefore are not table rows here: `ENABLE_ISSUER_METADATA` (fallback `true`), `ENABLE_SHADOW_MODE` (fallback `false`), `ENABLE_REBALANCE_CROSS_CHECK` (fallback `false`), and `REBALANCE_CROSS_CHECK_REQUIRE_AGREEMENT` (fallback `false`).

---

## Frontend Variables

> All `VITE_*` variables are embedded in the browser bundle at build time and are publicly readable.
> Never put private credentials in `VITE_*` variables.

### Frontend Core

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `VITE_API_URL` | Yes | `http://localhost:3001` | Backend API base URL used for all browser requests. | `https://api.example.com` | Must use HTTPS in production. |
| `VITE_WS_URL` | No | `ws://localhost:3001` | WebSocket base URL. | `wss://api.example.com` | Use `wss://` in production. |
| `VITE_API_VERSION` | No | `v1` | API version prefix appended under `/api`. Set to empty string for legacy `/api`. | `v1` | |
| `VITE_USE_LEGACY_API` | No | `false` | Forces legacy `/api/*` namespace and overrides `VITE_API_VERSION`. | `false` | |
| `VITE_WS_PATH` | No | `/socket.io` | WebSocket path appended to the resolved WebSocket base URL. | `/socket.io` | |
| `VITE_COINGECKO_API_KEY` | No | _(empty)_ | Optional browser-side CoinGecko key for higher price-feed rate limits. | _(use secrets manager)_ | ⚠️ SECRET — bundled into the browser build and visible to end users. Prefer backend-side key management. See [rotation guide](#coingecko_api_key--vite_coingecko_api_key). |
| `VITE_ENABLE_QUERY_DEVTOOLS` | No | `false` | Enables React Query Devtools outside the default development behavior. | `true` | |
| `VITE_ENABLE_BROWSER_PRICE_DEBUG` | No | `false` | Enables verbose price fallback logging in the browser console. | `true` | |
| `VITE_E2E_MOCK_WALLET` | No | _(empty)_ | Enables the deterministic mock wallet used by Playwright E2E tests. | `true` | |

### Frontend Observability

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `VITE_SENTRY_ENABLED` | No | `false` | Enables the frontend Sentry integration. | `true` | |
| `VITE_SENTRY_DSN` | No | _(empty)_ | Sentry DSN for browser error and session replay reporting. | _(see Sentry dashboard)_ | ⚠️ SECRET — if exposed beyond your app bundle, rotate via Sentry project settings. See [rotation guide](#sentry_dsn--vite_sentry_dsn). |
| `VITE_SENTRY_ENVIRONMENT` | No | `development` | Sentry environment tag. Set to the deployed tier, not the local Vite mode. | `production` | |
| `VITE_SENTRY_RELEASE` | No | _(empty)_ | Sentry release identifier. Use the full git SHA for deployed builds. | `abc1234def5678` | |
| `VITE_APP_VERSION` | No | _(empty)_ | Optional app version shown in error reports; falls back to `VITE_SENTRY_RELEASE` when unset. | `1.4.2` | |
| `VITE_SENTRY_TRACES_SAMPLE_RATE` | No | `0.1` | Fraction of page transactions sent to Sentry as traces (0–1). | `0.05` | |
| `VITE_SENTRY_REPLAYS_SESSION_SAMPLE_RATE` | No | `0` | Sentry Session Replay sample rate for normal sessions (0–1). | `0.01` | |
| `VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE` | No | `1` | Sentry Session Replay sample rate for sessions with errors (0–1). | `1` | |

### Frontend Analytics

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `VITE_ANALYTICS_ENABLED` | No | `false` | Enables privacy-respecting analytics (cookie-free, no PII). Automatically disabled when `VITE_DEMO_MODE=true`. | `true` | |
| `VITE_ANALYTICS_URL` | No | _(empty)_ | Base URL of your self-hosted Umami instance. | `https://analytics.example.com` | |
| `VITE_ANALYTICS_SITE_ID` | No | _(empty)_ | Umami website ID found in the Umami dashboard under **Settings → Websites**. | `a1b2c3d4-e5f6-...` | |

### Frontend Legacy / Compatibility

These variables exist for backward compatibility. Prefer configuring the equivalent backend variables.

| Variable | Required | Default | Description | Example | Security Note |
|---|---|---|---|---|---|
| `VITE_STELLAR_NETWORK` | No | `testnet` | Legacy Stellar network selector. | `mainnet` | |
| `VITE_CONTRACT_ADDRESS` | No | `CA...` | Legacy contract address for frontend-side lookups. | `CAAAA...AAAA` | |
| `VITE_REFLECTOR_ADDRESS` | No | testnet address | Legacy Reflector contract address. | `CDSWUUXGPWDZG76ISK6SUCVPZJMD5YUV66J2FXFXFGDX25XKZJIEITAO` | |
| `VITE_DEMO_MODE` | No | `true` | Legacy demo-mode flag. | `false` | |
| `VITE_DEBUG_API` | No | `false` | Legacy API debug flag. | `false` | |

---

## Validation

Run the same check used by CI whenever you change env examples, runtime env usage, or this document:

```bash
npm run validate:env-examples
```

The validator fails when:

- Required startup keys are missing from either example file.
- Runtime code references an env key absent from its example file.
- Either example file defines a key more than once.
- `backend/.env.example`, `frontend/.env.example`, and the tables in this document drift apart.

---

## Environment Reference Verification and Recovery (SPR-2026-296..300)

Run repeatable environment reference verification:

```bash
npm run validate:env-ref
```

### Clean Environment Validation (SPR-2026-296)
Contributors can verify startup validation and documented defaults without undocumented local state. In local/development mode, the validator falls back safely to `MINIMUM_VIABLE_LOCAL_DEFAULTS`:
- `NODE_ENV`: `development`
- `PORT`: `3001`
- `STELLAR_NETWORK`: `testnet`
- `STELLAR_HORIZON_URL`: `https://horizon-testnet.stellar.org`
- `ENABLE_AUTO_REBALANCER`: `false`
- `VITE_API_URL`: `http://localhost:3001`

### Safe Recovery & Rollback Boundaries (SPR-2026-297)
When deploying in `production` mode (`NODE_ENV=production`), production-only variables are strictly audited before work:
- `DATABASE_URL`: PostgreSQL connection URI (SQLite prohibited in production).
- `REDIS_URL`: Redis connection URI for queues and distributed rate limiting.
- `JWT_SECRET`: 32+ character cryptographically secure secret.
- `CORS_ORIGINS`: Explicit origins list (`*` prohibited).

If any production-only variable is missing or malformed, verification immediately halts at rollback boundary `HALT_BEFORE_TRAFFIC_SHIFT` and outputs the precise remediation action required.

### Input Validation & Secret Redaction (SPR-2026-298)
Port ranges (1-65535) and Stellar networks are strictly validated before rollout. All private keys (`S...`), JWT secrets, tokens, and passwords in failure messages are automatically redacted with `[REDACTED]`.

### Outcome Reporting (SPR-2026-299)
Validation emits three distinct signals:
- `VERIFIED`: Environment configuration satisfies all criteria.
- `TRANSIENT_DELAY`: Infrastructure warmup or service discovery pending (retry with exponential backoff).
- `BLOCKED`: Malformed configuration or missing production variables requiring owner intervention.

### Repeatability Smoke Check (SPR-2026-300)
A maintainer can run `scripts/environment-reference.test.mjs` or `runEnvironmentSmokeCheck()` repeatedly without environment leakage or side effects.
