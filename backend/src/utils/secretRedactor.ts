/**
 * Centralized utility for redacting sensitive secrets from strings, URLs, and objects.
 * Designed to prevent debug endpoint exposure and logging leaks of API keys or private keys.
 */

// Regular expressions for identifying sensitive data
const STELLAR_SECRET_REGEX = /S[A-Z2-7]{55}/g;
// Matches CoinGecko Pro API keys (typically cg-...) or simple UUIDs if they are in query params
const CG_API_KEY_REGEX = /c?g-[a-zA-Z0-9_-]{10,}/g;
// Matches general query parameter API keys: ?api_key=SECRET or &apikey=SECRET or ?x_cg_pro_api_key=SECRET
const QUERY_PARAM_KEY_REGEX = /([?&](?:api_key|apikey|x_cg_pro_api_key|x_cg_demo_api_key)=)[^&]+/gi;
// Matches Bearer tokens in Authorization header values
const BEARER_TOKEN_REGEX = /\bBearer\s+\S+/gi;
// Matches database/URI credentials, e.g. postgres://user:password@host
const URI_CREDENTIALS_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\\@\s:]+):([^/\\@\s]+)@/g;
// Matches the share hash in public share URLs; the hash alone grants access to the shared portfolio
const PUBLIC_SHARE_PATH_REGEX = /(\/portfolio\/share\/)[^/?#\s"']+/gi;
// Matches password/credential assignments or messages like password "...", password=..., password authentication failed for user "secret_admin"
const CREDENTIALS_KV_REGEX = /(password\s+authentication\s+failed\s+for\s+user\s+)(?:"[^"]*"|'[^']*'|\S+)|(\b(?:password|passwd|pwd)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi;

const REDACTED_HINT = '[REDACTED]';

const SENSITIVE_KEY_TOKENS = [
    'secret',
    'secretkey',
    'signersecret',
    'privatekey',
    'seed',
    'apikey',
    'api_key',
    'authorization',
    'token',
    'password',
    'x-cg-pro-api-key',
    'x-cg-demo-api-key',
    'webhookurl',
    'webhook',
    'smtppass',
    'smtpuser',
    'smtp_pass',
    'emailaddress',
    'email',
];

const normalizeKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * True when a field name itself denotes a secret (`apiKey`, `smtp_pass`, …).
 * Exported so the response path can mask sensitive `details` fields with the
 * same key list the logger and the debug endpoint use.
 */
export const isSensitiveKey = (key: string): boolean => {
    const normalized = normalizeKey(key);
    return SENSITIVE_KEY_TOKENS.some(token => normalized.includes(normalizeKey(token)));
};

const toPlainError = (error: Error): { name: string; message: string; stack?: string } => ({
    name: error.name,
    message: error.message,
    stack: error.stack,
});

/**
 * Redacts sensitive tokens from a given string.
 */
export function redactString(str: string): string {
    if (typeof str !== 'string') return str;

    let redacted = str
        // Redact Stellar Secrets
        .replace(STELLAR_SECRET_REGEX, REDACTED_HINT)
        // Redact explicit CoinGecko Keys if identifiable
        .replace(CG_API_KEY_REGEX, REDACTED_HINT)
        // Redact keys in URLs
        .replace(QUERY_PARAM_KEY_REGEX, `$1${REDACTED_HINT}`)
        // Redact public share hashes in request paths
        .replace(PUBLIC_SHARE_PATH_REGEX, `$1${REDACTED_HINT}`)
        // Redact Bearer tokens
        .replace(BEARER_TOKEN_REGEX, `Bearer ${REDACTED_HINT}`)
        // Redact URI credentials (e.g. postgres://user:password@host -> postgres://[REDACTED]@[host])
        .replace(URI_CREDENTIALS_REGEX, `$1${REDACTED_HINT}@`)
        // Redact password and credential key-value patterns
        .replace(CREDENTIALS_KV_REGEX, (_match, p1, p2) => `${p1 || p2}${REDACTED_HINT}`);

    return redacted;
}

/**
 * Deeply traverses an object or array and redacts sensitive string values.
 * Safe for JSON serialization.
 */
export function redactObject<T>(obj: T): T {
    if (obj === null || obj === undefined) return obj;

    if (obj instanceof Error) {
        return toPlainError(obj) as unknown as T;
    }

    if (typeof obj === 'string') {
        return redactString(obj) as unknown as T;
    }

    if (Array.isArray(obj)) {
        return obj.map(item => redactObject(item)) as unknown as T;
    }

    if (typeof obj === 'object') {
        const redactedObj: any = {};
        for (const [key, value] of Object.entries(obj)) {
            // Mask keys themselves that might accidentally be a secret (rare)
            const safeKey = redactString(key);

            // Mask header objects explicitly if they contain API keys
            if (isSensitiveKey(safeKey)) {
                redactedObj[safeKey] = REDACTED_HINT;
            } else {
                redactedObj[safeKey] = redactObject(value);
            }
        }
        return redactedObj as T;
    }

    return obj;
}

/**
 * Helper to wrap console.log arguments.
 * Usage: console.log(...redactArgs(args))
 */
export function redactArgs(args: any[]): any[] {
    return args.map(arg => redactObject(arg));
}
