

import { Horizon, StellarToml, StrKey } from '@stellar/stellar-sdk';
import type { IssuerMetadata } from '../types/index.js';
import { logger } from '../utils/logger.js';


const CACHE_TTL_MS = Number(process.env.ISSUER_METADATA_TTL_MS) || 6 * 60 * 60 * 1000; // 6 hours

// Strict hostname pattern: lowercase ASCII labels, at least one dot, no scheme/path/port/credentials
const SAFE_DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export class IssuerMetadataValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssuerMetadataValidationError';
  }
}

type CacheEntry = {
  data: IssuerMetadata;
  fetchedAt: number;
  expires: number;
};

const cache = new Map<string, CacheEntry>();
// Tracks the last authorized home_domain observed for each issuer account so a
// domain change after caching is detected without mutating the old domain's entry.
const lastDomainByIssuer = new Map<string, string>();

const network = (process.env.STELLAR_NETWORK || 'testnet').toLowerCase();
const horizonUrl = process.env.STELLAR_HORIZON_URL || 
  (network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
const server = new Horizon.Server(horizonUrl);


export interface IssuerMetadataResult {
  data: IssuerMetadata;
  stale: boolean;
  fetchedAtMs: number;
  expiresAtMs: number;
  source: 'cache' | 'network' | 'stale';
}

function assertValidIssuerAccount(issuerAccount: string): string {
  const trimmed = typeof issuerAccount === 'string' ? issuerAccount.trim() : '';
  if (!StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new IssuerMetadataValidationError(
      'Issuer account must be a valid Stellar Ed25519 public key (G...)'
    );
  }
  return trimmed;
}

function normalizeAndValidateDomain(domain: string): string {
  const normalized = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
  if (!normalized || !SAFE_DOMAIN_PATTERN.test(normalized)) {
    throw new IssuerMetadataValidationError(
      'Issuer home domain must be a valid fully qualified hostname'
    );
  }
  return normalized;
}

function safeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function safeHttpUrl(value: unknown): string | undefined {
  const raw = safeOptionalString(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return raw;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function toMetadata(toml: Awaited<ReturnType<typeof StellarToml.Resolver.resolve>>): IssuerMetadata {
  if (!toml || typeof toml !== 'object' || Array.isArray(toml)) {
    throw new IssuerMetadataValidationError('Issuer TOML response is malformed');
  }
  const metadata: IssuerMetadata = {
    org_name: safeOptionalString(toml.ORG_NAME),
    org_url: safeHttpUrl(toml.ORG_URL),
    org_logo: safeHttpUrl(toml.ORG_LOGO),
    org_description: safeOptionalString(toml.ORG_DESCRIPTION),
    version: safeOptionalString(toml.VERSION),
  };
  if (!metadata.org_name) {
    throw new IssuerMetadataValidationError(
      'Issuer TOML response is incomplete: ORG_NAME is required'
    );
  }
  return metadata;
}

function recordObservedDomain(issuerAccount: string, normalizedDomain: string): void {
  const previousDomain = lastDomainByIssuer.get(issuerAccount);
  if (previousDomain && previousDomain !== normalizedDomain) {
    logger.warn('[IssuerMetadata] Issuer home_domain changed after caching; resolving new domain', {
      issuerAccount,
      previousDomain,
      nextDomain: normalizedDomain,
    });
  }
  lastDomainByIssuer.set(issuerAccount, normalizedDomain);
}


async function loadIssuerMetadataWithStatus(
  domain: string,
  options?: { forceRefresh?: boolean }
): Promise<IssuerMetadataResult> {
  const normalizedDomain = normalizeAndValidateDomain(domain);
  const now = Date.now();
  const cached = cache.get(normalizedDomain);
  const forceRefresh = !!options?.forceRefresh;

  if (cached && cached.expires > now && !forceRefresh) {
    logger.debug('[IssuerMetadata] Cache hit', { domain: normalizedDomain });
    return {
      data: cached.data,
      stale: false,
      fetchedAtMs: cached.fetchedAt,
      expiresAtMs: cached.expires,
      source: 'cache',
    };
  }

  logger.debug('[IssuerMetadata] Fetching from network', { domain: normalizedDomain, forceRefresh });
  try {
    const toml = await StellarToml.Resolver.resolve(normalizedDomain);
    const data = toMetadata(toml);
    const fetchedAt = Date.now();
    const expires = fetchedAt + CACHE_TTL_MS;
    cache.set(normalizedDomain, { data, fetchedAt, expires });
    return { data, stale: false, fetchedAtMs: fetchedAt, expiresAtMs: expires, source: 'network' };
  } catch (error) {
    if (cached) {
      logger.warn('[IssuerMetadata] Network fetch failed or returned invalid metadata; serving stale cached metadata', {
        domain: normalizedDomain,
        error: String(error),
      });
      return {
        data: cached.data,
        stale: true,
        fetchedAtMs: cached.fetchedAt,
        expiresAtMs: cached.expires,
        source: 'stale',
      };
    }
    logger.warn('[IssuerMetadata] Network fetch failed (nothing cached to serve)', {
      domain: normalizedDomain,
      error: String(error),
    });
    throw error;
  }
}


export async function fetchIssuerMetadata(
  domain: string,
  options?: { forceRefresh?: boolean }
): Promise<IssuerMetadata> {
  const result = await fetchIssuerMetadataWithStatus(domain, options);
  return result.data;
}


export async function fetchIssuerMetadataWithStatus(
  domain: string,
  options?: { forceRefresh?: boolean }
): Promise<IssuerMetadataResult> {
  return loadIssuerMetadataWithStatus(domain, options);
}


export function getCachedMetadata(domain: string): IssuerMetadata | undefined {
  let normalizedDomain: string;
  try {
    normalizedDomain = normalizeAndValidateDomain(domain);
  } catch {
    return undefined;
  }
  const entry = cache.get(normalizedDomain);
  if (entry && entry.expires > Date.now()) {
    return entry.data;
  }
  return undefined;
}


export async function getMetadata(issuerAccount: string): Promise<IssuerMetadata | undefined> {
  try {
    const validIssuer = assertValidIssuerAccount(issuerAccount);
    logger.debug('[IssuerMetadata] Loading account from Horizon', { issuerAccount: validIssuer });
    const account = await server.loadAccount(validIssuer);
    const homeDomain = account.home_domain;
    if (!homeDomain) {
      logger.debug('[IssuerMetadata] Account has no home domain', { issuerAccount: validIssuer });
      return undefined;
    }
    const normalizedDomain = normalizeAndValidateDomain(homeDomain);
    recordObservedDomain(validIssuer, normalizedDomain);
    return await fetchIssuerMetadata(normalizedDomain);
  } catch (error) {
    logger.warn('[IssuerMetadata] Failed to load account/metadata', { issuerAccount, error: String(error) });
    return undefined;
  }
}


export async function getMetadataWithStatus(issuerAccount: string): Promise<IssuerMetadataResult | undefined> {
  try {
    const validIssuer = assertValidIssuerAccount(issuerAccount);
    logger.debug('[IssuerMetadata] Loading account from Horizon', { issuerAccount: validIssuer });
    const account = await server.loadAccount(validIssuer);
    const homeDomain = account.home_domain;
    if (!homeDomain) {
      logger.debug('[IssuerMetadata] Account has no home domain', { issuerAccount: validIssuer });
      return undefined;
    }
    const normalizedDomain = normalizeAndValidateDomain(homeDomain);
    recordObservedDomain(validIssuer, normalizedDomain);
    return await loadIssuerMetadataWithStatus(normalizedDomain);
  } catch (error) {
    logger.warn('[IssuerMetadata] Failed to load account/metadata', { issuerAccount, error: String(error) });
    return undefined;
  }
}


export async function forceRefreshMetadata(issuerAccount: string): Promise<IssuerMetadataResult> {
  const validIssuer = assertValidIssuerAccount(issuerAccount);
  const account = await server.loadAccount(validIssuer);
  const homeDomain = account.home_domain;
  if (!homeDomain) {
    throw new Error(`Issuer account ${validIssuer} has no home domain to refresh`);
  }
  const normalizedDomain = normalizeAndValidateDomain(homeDomain);
  recordObservedDomain(validIssuer, normalizedDomain);
  logger.info('[IssuerMetadata] Force-refreshing issuer metadata', {
    issuerAccount: validIssuer,
    homeDomain: normalizedDomain,
  });
  return loadIssuerMetadataWithStatus(normalizedDomain, { forceRefresh: true });
}


export async function warmIssuerMetadataCache(issuerAccounts: string[]): Promise<number> {
  let warmed = 0;
  for (const issuerAccount of issuerAccounts) {
    try {
      const validIssuer = assertValidIssuerAccount(issuerAccount);
      const account = await server.loadAccount(validIssuer);
      const homeDomain = account.home_domain;
      if (homeDomain) {
        const normalizedDomain = normalizeAndValidateDomain(homeDomain);
        recordObservedDomain(validIssuer, normalizedDomain);
        const result = await loadIssuerMetadataWithStatus(normalizedDomain);
        if (result.source === 'network' || result.source === 'cache') {
          warmed += 1;
        }
        logger.debug('[IssuerMetadata] Cache warmed', {
          issuerAccount: validIssuer,
          homeDomain: normalizedDomain,
          source: result.source,
        });
      }
    } catch (error) {
      logger.warn('[IssuerMetadata] Cache warm-up failed for issuer', { issuerAccount, error: String(error) });
    }
  }
  return warmed;
}

export const issuerMetadataService = {
  fetchIssuerMetadata,
  fetchIssuerMetadataWithStatus,
  getCachedMetadata,
  getMetadata,
  getMetadataWithStatus,
  forceRefreshMetadata,
  warmIssuerMetadataCache,
  getCacheStats: () => ({
    entries: cache.size,
    ttlMs: CACHE_TTL_MS,
  }),
};
