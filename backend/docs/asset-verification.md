# Issuer Verification for Unlisted Assets

Unlisted assets submitted by users go through an explicit review workflow instead of
being silently trusted (#1412).

## States

| Status | Enabled | Meaning |
| --- | --- | --- |
| `pending` | no | Submitted by a user, awaiting admin review |
| `verified` | yes | Approved by an admin; tradable and visible in the catalog |
| `rejected` | no | Reviewed and refused |

A pending or rejected asset is stored **disabled**, so it never appears in the enabled
catalog (`assetRegistryService.list(true)`) and cannot be traded. Assets that predate
the workflow report `verified`, preserving existing behaviour.

Only `pending` assets can be decided on; a second decision returns 409.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/v1/assets/submissions` | JWT | Submit an unlisted asset |
| `GET` | `/api/v1/admin/assets/submissions` | admin | List pending submissions |
| `POST` | `/api/v1/admin/assets/:symbol/verification` | admin | `{ "decision": "approve" \| "reject", "notes": "…" }` |

Submissions record `submitted_by`; decisions record `reviewed_by`, `reviewed_at`, and
the reviewer's `notes`. Both sides are written to the audit log.

## Frontend

`AssetVerificationBadge` flags an asset's status in `AssetSearch` and `AssetSelector`.
Verified assets show no badge by default (verified is the norm); `pending` renders an
amber "Unverified issuer" badge and `rejected` a red one, each with an explanatory
tooltip.

## Storage

The `assets` table gains `verification_status`, `verification_notes`, `submitted_by`,
`reviewed_by`, and `reviewed_at`, added by an idempotent column migration that defaults
existing rows to `verified`.

## Reconciliation outcome tracing (#2473)

Asset registry reconciliation emits structured `[ASSET-REGISTRY] reconciliation <outcome>`
records (`event: "asset_registry_reconciliation"`) so operators can diagnose canonical
code, issuer identity and outcome without credentials or raw context identifiers.

| Field | Meaning |
| --- | --- |
| `outcome` | `success`, `rejected`, or `delisted` |
| `reasonCode` | Stable machine-readable reason (e.g. `PORTFOLIO_LOAD_RECONCILED`, `ASSET_DELISTED_DURING_LOAD`, `ISSUER_REJECTED`, `SOURCE_REFRESH_FAILED`) |
| `canonicalCode` | Upper-cased, redacted asset symbol |
| `issuerIdentity` / `issuerType` | `classic` (`G…`), `contract` (`C…`), `native` (`XLM`), or `unknown`; secrets (`S…`) are replaced with `[REDACTED]` |
| `correlationRef` | `corr-<8-hex>` SHA-256 prefix of the active correlation ID, or `none` when absent |
| `statusFlags` | Safe booleans/enums describing enabled, quarantine, staleness and verification state |

`redactCorrelationId()` derives `correlationRef` from the explicit ID or the active
request context. The shared logger suppresses raw `requestId`/`correlation_id` mixin
fields for these events, so only the redacted reference is serialized.

During portfolio import (`portfolioImportService`) a read-only snapshot of listed
symbols (`getListedSymbolsSnapshot()`, no auto-quarantine writes on unrelated assets)
is captured before the source is consumed. `assetRegistryService.reconcileForPortfolioLoad()`
uses that snapshot to distinguish an asset that disappeared or was disabled mid-load
(`delisted` / `ASSET_DELISTED_DURING_LOAD`) from an unknown code (`rejected` /
`ASSET_UNKNOWN`), while preserving the exact existing row-validation errors.

Failures in the create/verification paths are traced with distinct reason codes
(`VALIDATION_FAILED`, `ASSET_CONFLICT`, `REGISTRY_OPERATION_FAILED`,
`ASSET_NOT_FOUND`, `VERIFICATION_NOT_PENDING`, `VERIFICATION_PERSISTENCE_FAILED`)
and post-write reads are excluded from the rejection catch so persisted changes are
never reported as rejected.

**Edge cases / rollback:** No persisted state, API responses or validation error strings
change; reverting the service, logger mixin guard and import hook restores prior
behaviour with no migration required.
