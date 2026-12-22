# Backend Boundary and Reliability Contracts

This document summarizes the observable service and route boundary behaviors for portfolio exports, refresh token rotation, public portfolio share links, and bulk portfolio imports.

## Portfolio Export Snapshot Recovery (`#2481`)

- `recoverPortfolioExportSnapshot` in `backend/src/services/portfolioExportService.ts` wraps snapshot serialization in a bounded retry loop (default `maxRetries: 2`, up to 3 attempts) while reading portfolio and rebalance history once.
- Partial output from mid-file serialization interruptions (thrown errors, premature PDF stream closure, or truncated JSON/CSV/PDF payloads) is discarded between attempts.
- If all bounded attempts fail, `recoverPortfolioExportSnapshot` returns `{ status: 'unknown', reason, attempts, partialOutputDiscarded: true }` and `getPortfolioExport` throws `ExportSerializationError`.
- Scheduled exports (`runScheduledExport`) skip email delivery whenever the snapshot enters `unknown` state, preventing partial or duplicate deliveries.

## Refresh Token Rotation Boundary Response (`#2495`)

- `rotateRefreshToken` in `backend/src/services/refreshTokenService.ts` serializes concurrent refresh requests presenting the same token hash.
- When two refreshes arrive with the same token, only the first rotates the token within the active family and bound account (`status: 'rotated'`). The second observes the rotated-out record, revokes the token family, and returns `{ status: 'reused', code: 'REFRESH_TOKEN_REUSED', familyId, userAddress, familyRevoked: true }`.
- `POST /api/v1/auth/refresh` returns `401 UNAUTHORIZED` with `{ reason: outcome.code }` for non-rotated outcomes while preserving the existing `200` token payload on success.

## Public Portfolio Share Token Boundary Response (`#2490`)

- `resolvePublicShareBoundaryResponse` in `backend/src/services/publicShare.ts` always validates live revocation and expiry state from storage rather than serving stale cached entries.
- Active share views preserve owner-approved `scope: 'read_only'`, masked owner address, and `expiresAt`, and return `Cache-Control: no-cache, must-revalidate`.
- Revoked or expired share URLs return `410 GONE` with `Cache-Control: no-store` on both `GET /portfolio/share/:hash` and `GET /portfolio/share/:hash/og.png`.

## Portfolio Import Validation Edge Cases (`#2489`)

- `portfolioImportService.ts` supports optional `issuer` / `issuer_id` columns (CSV), `ASSET:ISSUER` notation, and `issuer` / `issuer_id` fields (JSON).
- Repeated assets with conflicting issuer IDs are rejected atomically with a row-level error on `field: 'issuer'`.
- Large imports containing even a single invalid row are rejected atomically with exact row-level errors and no partial or duplicate allocation effects.
