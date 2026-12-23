import type { AssetDbRecord } from './databaseService.js'

interface AssetFreshnessDatabase {
    prepare(sql: string): { run(...params: (string | number | null)[]): { changes: number | bigint } }
}

/** Commit a refresh only to the exact identity and policy state it observed. */
export function setAssetFreshnessIfUnchanged(
    db: AssetFreshnessDatabase,
    expected: AssetDbRecord,
    lastRefreshedAt: string,
    isQuarantined: boolean,
): boolean {
    const result = db.prepare(`
        UPDATE assets SET last_refreshed_at = ?, is_quarantined = ?, updated_at = ?
        WHERE symbol = ? AND created_at = ? AND updated_at = ?
          AND issuer_account IS ? AND contract_address IS ? AND coingecko_id IS ?
          AND enabled = ? AND is_quarantined = ? AND last_refreshed_at IS ?
          AND COALESCE(verification_status, 'verified') = ?
    `).run(
        lastRefreshedAt, isQuarantined ? 1 : 0, new Date().toISOString(), expected.symbol, expected.registryCreatedAt, expected.registryUpdatedAt,
        expected.issuerAccount ?? null, expected.contractAddress ?? null, expected.coingeckoId ?? null,
        expected.enabled ? 1 : 0, expected.isQuarantined ? 1 : 0, expected.lastRefreshedAt ?? null,
        expected.verificationStatus ?? 'verified',
    )
    return Number(result.changes) === 1
}
