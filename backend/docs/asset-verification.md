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

## Reconciliation tracing

Asset registry lifecycle operations and portfolio-load reconciliation emit structured
`[ASSET-REGISTRY] reconciliation <outcome>` logs (`success`, `rejected`, or `delisted`)
with:

- `canonicalCode` (normalized uppercase symbol)
- `issuerIdentity` and `issuerType` (`classic`, `contract`, `native`, or `unknown`, redacted if a secret-like value is supplied)
- `correlationRef` (`corr-<8-hex>` SHA-256 digest of the active correlation ID, or `none`)
- `reasonCode` (including `ASSET_DELISTED_DURING_LOAD` when a previously listed asset disappears or is disabled while a portfolio is loading)

Raw correlation IDs and credentials are never emitted in reconciliation logs. See
[`docs/OBSERVABILITY.md`](../../docs/OBSERVABILITY.md#asset-registry-reconciliation-outcomes)
for the full field list.

## Frontend

`AssetVerificationBadge` flags an asset's status in `AssetSearch` and `AssetSelector`.
Verified assets show no badge by default (verified is the norm); `pending` renders an
amber "Unverified issuer" badge and `rejected` a red one, each with an explanatory
tooltip.

## Storage

The `assets` table gains `verification_status`, `verification_notes`, `submitted_by`,
`reviewed_by`, and `reviewed_at`, added by an idempotent column migration that defaults
existing rows to `verified`.
