# Asset Registry Reconciliation

Reconciliation of asset registry entries during source refreshes and portfolio
loading handles mid-flight delistings, transient failures, and ambiguous writes
without duplicating committed writes or falsely reporting success (SPR-2026-352,
#2471).

## States

Each reconciliation outcome (`AssetReconciliationResult`) reports an explicit
`state` and machine-readable `reason`:

| State | Meaning |
| --- | --- |
| `reconciled` | Asset exists in the registry and is fresh or refreshed |
| `delisted` | Asset was removed from the registry before or during reconciliation |
| `disabled` | Asset exists but is disabled |
| `quarantined` | Asset exists and is quarantined due to expired freshness |
| `unknown` | Outcome cannot be confirmed (read error or ambiguous write failure) |
| `failed` | Upstream source check failed without expiring quarantine |

Reason codes:

- `FRESH`, `REFRESHED`, `ALREADY_COMMITTED`
- `ASSET_DELISTED`, `ASSET_DISABLED`, `ASSET_QUARANTINED`
- `SOURCE_NOT_LISTED`, `SOURCE_ERROR`, `SOURCE_TIMEOUT`
- `READ_ERROR`, `WRITE_OUTCOME_UNKNOWN`

## Bounded Retry Policy

`assetRegistryService.reconcileAssetSource(symbol, options)` and
`assetRegistryService.reconcilePortfolioAssets(symbols, options)` use bounded
retries (default `maxAttempts: 3`, clamped to `1..5`, linear backoff via
`retryDelayMs`, per-attempt upstream `timeoutMs` defaulting to `10000` ms):

- **Retryable**: HTTP `429` and `5xx`, network failures, timeouts, and transient
  registry read errors.
- **Non-retryable (fail fast)**: HTTP `404` / other `4xx`, missing CoinGecko ID
  in the upstream payload (`SOURCE_NOT_LISTED`), and missing/delisted registry
  records (`ASSET_DELISTED`).
- Before every attempt (including retries), the asset is re-read from the
  registry. If it was delisted while a request or backoff delay was in flight,
  retries stop immediately and the result is `state: 'delisted'`.

## Duplicate-Write Safety

Freshness and quarantine mutations go through an existence-checked commit helper:

1. Symbols already recorded in `committedSymbols` during a reconciliation pass
   are skipped without issuing another write (`alreadyCommitted: true`).
2. Duplicate or mixed-case symbols in portfolio reconciliation and batch refresh
   are normalized and deduplicated before processing.
3. The asset row is re-read immediately before `setAssetFreshness`, and the
   update result (`changes > 0`) is checked. A `false` return indicates a
   concurrent delisting and returns `state: 'delisted'` rather than success.
4. Assets already in the desired state (for example already quarantined) are not
   written again.
5. If `setAssetFreshness` throws ambiguously, the write is **never** retried
   blindly. The row is re-read once to confirm whether the write committed:
   - Row missing -> `delisted`
   - Row matches target state -> `alreadyCommitted: true`
   - Still unconfirmed or unreadable -> explicit `unknown` (`retryable: false`)

## Portfolio Loading Reconciliation

`assetRegistryService.reconcilePortfolioAssets(symbols, options)` returns:

- `status`: `'reconciled' | 'degraded' | 'unknown'` (`'unknown'` takes
  precedence over `'degraded'`)
- `safeToTrade`: `true` only when `status === 'reconciled'`
- Categorized arrays: `activeSymbols`, `delistedSymbols`, `disabledSymbols`,
  `quarantinedSymbols`, `unknownSymbols`, `failedSymbols`
- Per-symbol `assets` map and `reconciledAt` timestamp

## Observable API Changes

- `POST /api/v1/admin/assets/:symbol/refresh` preserves `{ symbol, success, asset }`
  and adds a `reconciliation` object with `{ state, reason, attempts, wrote,
  alreadyCommitted, retryable, error }`. The same outcome fields are included in
  the audit log event `asset_registry_source_refreshed`.
- `POST /api/v1/admin/assets/refresh` preserves `results[symbol].success` and
  `error`, and adds `state`, `reason`, `attempts`, `wrote`, and
  `alreadyCommitted` per asset.
- `checkAndApplyAutoQuarantine` now checks the `setAssetFreshness` return value
  and catches persistence failures, setting `reconciliationState` to `'delisted'`
  or `'unknown'` rather than silently reporting a quarantine write succeeded.
  `list(true)` excludes records whose `reconciliationState` is `'delisted'` or
  `'unknown'`.
