/** Settings of the token revocation service, described in docs/ENVIRONMENT.md. */
export interface TokenRevocationConfig {
    maxAttempts: number
    retryBaseDelayMs: number
    attemptTimeoutMs: number
    redisRecheckMs: number
    maxHeld: number
}

interface Setting {
    env: string
    fallback: number
    min: number
    max: number
}

/** A user-wide revocation waits for its retries; these maximums keep the retries to 17.5 seconds. */
const SETTINGS: Record<keyof TokenRevocationConfig, Setting> = {
    maxAttempts: { env: 'TOKEN_REVOCATION_MAX_ATTEMPTS', fallback: 3, min: 1, max: 5 },
    retryBaseDelayMs: { env: 'TOKEN_REVOCATION_RETRY_BASE_DELAY_MS', fallback: 100, min: 0, max: 500 },
    attemptTimeoutMs: { env: 'TOKEN_REVOCATION_ATTEMPT_TIMEOUT_MS', fallback: 500, min: 10, max: 2_000 },
    redisRecheckMs: { env: 'TOKEN_REVOCATION_REDIS_RECHECK_MS', fallback: 30_000, min: 10, max: 3_600_000 },
    maxHeld: { env: 'TOKEN_REVOCATION_MAX_HELD', fallback: 10_000, min: 1, max: 1_000_000 },
}

export function parseTokenRevocationConfig(
    env: NodeJS.ProcessEnv = process.env,
): { config: TokenRevocationConfig; errors: string[] } {
    const errors: string[] = []

    const read = ({ env: name, fallback, min, max }: Setting): number => {
        const raw = env[name]?.trim()
        if (!raw) return fallback
        const parsed = Number(raw)
        if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
            errors.push(`${name} '${raw}' is invalid. Provide an integer between ${min} and ${max}.`)
            return fallback
        }
        return parsed
    }

    return {
        config: {
            maxAttempts: read(SETTINGS.maxAttempts),
            retryBaseDelayMs: read(SETTINGS.retryBaseDelayMs),
            attemptTimeoutMs: read(SETTINGS.attemptTimeoutMs),
            redisRecheckMs: read(SETTINGS.redisRecheckMs),
            maxHeld: read(SETTINGS.maxHeld),
        },
        errors,
    }
}
