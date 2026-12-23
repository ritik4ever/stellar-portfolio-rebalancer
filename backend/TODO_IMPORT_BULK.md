# TODO - Bulk Import Portfolio Allocations (/api/v1/portfolio/import)

## Validation recovery behavior

If an asset registry lookup throws for one symbol, import validation continues
for other symbols and returns a row-level `asset` validation error with the
message `Asset validation unavailable for: SYMBOL`. The import is rejected with
the existing 400 validation response, so clients can retry after the registry
recovers without creating a partial portfolio. `meta.validRows` counts rows
without row-specific errors; global errors such as an invalid allocation sum
do not reduce that count.

- [ ] Implement backend endpoint accepting JSON or CSV bulk allocations.
- [ ] Add CSV parsing without external ripgrep/search (use manual implementation).
- [ ] Validate: allocations sum to 100%, max 10 assets, valid asset codes, per-row validation errors with row/field detail.
- [ ] Create new portfolio from imported data.
- [ ] Ensure error responses have consistent structure.
- [ ] Update frontend: add file upload import button and UI to submit file.
- [ ] Add frontend parsing for JSON/CSV or send raw to backend.
- [ ] Add tests (backend + minimal frontend) for validation and parsing.
- [ ] Run backend/frontend test/lint/build.

