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

## Issuer metadata refresh trust boundaries

Metadata lookup and admin refresh (`GET /api/admin/issuer-metadata/:issuer`, `POST /api/admin/issuer-metadata/:issuer/refresh`) enforce:

- **Valid Stellar issuer public key:** malformed keys and secret keys (`S...`) are rejected with `400 VALIDATION_ERROR` (`IssuerMetadataValidationError`) before querying Horizon.
- **Validated `home_domain`:** only normalized fully qualified hostnames are resolved via `stellar.toml` (schemes, paths, ports, credentials, and loopback/IP literals are rejected).
- **Incomplete or malformed metadata protection:** responses missing a non-empty `ORG_NAME` never overwrite a valid cached entry (the prior entry is served flagged `stale: true, source: 'stale'`); uncached incomplete responses fail with `IssuerMetadataValidationError`.
- **Safe URL fields:** `org_url` and `org_logo` accept only `http:` / `https:` URLs.
- **Domain-change isolation:** if an issuer's `home_domain` changes after caching, the service logs a warning and resolves the new domain without mutating the old domain's cache entry.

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
