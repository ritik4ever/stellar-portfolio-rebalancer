import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { getAuthConfig } from '../services/authService.js'
import { tokenRevocationService } from '../services/tokenRevocation.js'
import { fail } from '../utils/apiResponse.js'

export interface JwtUser {
    address: string
}

interface AccessJwtPayload extends jwt.JwtPayload {
    sub: string
    type: 'access'
}

declare global {
    namespace Express {
        interface Request {
            user?: JwtUser
        }
    }
}

export async function requireJwt(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const authHeader = req.headers.authorization
        const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined
        if (!token) {
            fail(res, 401, 'UNAUTHORIZED', 'Missing or invalid Authorization header')
            return
        }

        const verification = verifyAccessTokenWithRotation(token)
        if (!verification.ok) {
            const isExpired = verification.reason === 'expired'
            fail(
                res,
                401,
                isExpired ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED',
                isExpired ? 'Access token expired' : 'Invalid access token'
            )
            return
        }

        const revoked = await tokenRevocationService.isAccessTokenRevoked(
            token,
            verification.payload.sub,
            typeof verification.payload.iat === 'number' ? verification.payload.iat : undefined,
        )
        if (revoked) {
            fail(res, 401, 'UNAUTHORIZED', 'Token revoked')
            return
        }

        req.user = { address: verification.payload.sub }
        ;(req as any).auth = { exp: verification.payload.exp }
        next()
    } catch {
        fail(res, 401, 'UNAUTHORIZED', 'Invalid access token')
    }
}

export function requireJwtWhenEnabled(req: Request, res: Response, next: NextFunction): void | Promise<void> {
    if (!getAuthConfig().enabled) return next()
    return requireJwt(req, res, next)
}

function verifyAccessTokenWithRotation(token: string):
    | { ok: true; payload: AccessJwtPayload }
    | { ok: false; reason: 'expired' | 'invalid' } {
    const currentSecret = process.env.JWT_SECRET
    if (!currentSecret || currentSecret.length < 32) {
        return { ok: false, reason: 'invalid' }
    }

    const skewSec = getJwtClockSkewSec()
    const currentResult = verifyWithSecret(token, currentSecret, skewSec)
    if (currentResult.ok) return currentResult
    if (currentResult.reason === 'expired') return currentResult

    const previousSecret = process.env.JWT_PREVIOUS_SECRET
    if (!isPreviousSecretWithinGracePeriod(previousSecret)) {
        return currentResult
    }

    return verifyWithSecret(token, previousSecret as string, skewSec)
}

function verifyWithSecret(token: string, secret: string, skewSec = 0):
    | { ok: true; payload: AccessJwtPayload }
    | { ok: false; reason: 'expired' | 'invalid' } {
    try {
        const decoded = jwt.verify(token, secret, { clockTolerance: skewSec })
        if (!isAccessPayload(decoded)) {
            return { ok: false, reason: 'invalid' }
        }
        return { ok: true, payload: decoded }
    } catch (error) {
        if (error instanceof jwt.TokenExpiredError) {
            return { ok: false, reason: 'expired' }
        }
        return { ok: false, reason: 'invalid' }
    }
}

function isAccessPayload(payload: string | jwt.JwtPayload): payload is AccessJwtPayload {
    return (
        typeof payload === 'object' &&
        payload !== null &&
        typeof payload.sub === 'string' &&
        payload.type === 'access'
    )
}

function getJwtClockSkewSec(): number {
    const raw = (process.env.JWT_CLOCK_SKEW_SEC || '0').trim()
    const parsed = Number.parseInt(raw, 10)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function isPreviousSecretWithinGracePeriod(previousSecret: string | undefined): boolean {
    if (!previousSecret || previousSecret.length < 32) return false
    const graceUntilRaw = process.env.JWT_PREVIOUS_SECRET_GRACE_UNTIL
    if (!graceUntilRaw) return false
    const graceUntilMs = Date.parse(graceUntilRaw)
    if (Number.isNaN(graceUntilMs)) return false
    return Date.now() <= graceUntilMs
}

/**
 * Verify access token for WebSocket connections
 * Returns token payload with expiry info, or error details for hardened auth
 * @param token JWT access token from Authorization header or WebSocket query param
 * @returns verification result with payload (including exp) or error details
 */
export function verifyAccessTokenForWebSocket(token: string):
    | { ok: true; payload: AccessJwtPayload; expiresAt: Date }
    | { ok: false; reason: 'expired' | 'invalid' | 'missing_secret'; message: string } {
    if (!token) {
        return { ok: false, reason: 'invalid', message: 'Token is required' }
    }

    const currentSecret = process.env.JWT_SECRET
    if (!currentSecret || currentSecret.length < 32) {
        return { ok: false, reason: 'missing_secret', message: 'JWT secret not configured' }
    }

    const skewSec = getJwtClockSkewSec()
    const currentResult = verifyWithSecretAndExp(token, currentSecret, skewSec)
    if (currentResult.ok) return currentResult
    if (currentResult.reason === 'expired') return currentResult

    const previousSecret = process.env.JWT_PREVIOUS_SECRET
    if (!isPreviousSecretWithinGracePeriod(previousSecret)) {
        return currentResult
    }

    return verifyWithSecretAndExp(token, previousSecret as string, skewSec)
}

function verifyWithSecretAndExp(token: string, secret: string, skewSec = 0):
    | { ok: true; payload: AccessJwtPayload; expiresAt: Date }
    | { ok: false; reason: 'expired' | 'invalid'; message: string } {
    try {
        const decoded = jwt.verify(token, secret, { clockTolerance: skewSec }) as jwt.JwtPayload
        if (!isAccessPayload(decoded)) {
            return { ok: false, reason: 'invalid', message: 'Invalid token payload' }
        }

        // Extract expiry from JWT
        const expiryTimestamp = decoded.exp ? decoded.exp * 1000 : null
        if (!expiryTimestamp) {
            return { ok: false, reason: 'invalid', message: 'Token missing exp claim' }
        }

        return { ok: true, payload: decoded, expiresAt: new Date(expiryTimestamp) }
    } catch (error) {
        if (error instanceof jwt.TokenExpiredError) {
            return { ok: false, reason: 'expired', message: 'Token has expired' }
        }
        return { ok: false, reason: 'invalid', message: error instanceof Error ? error.message : 'Token verification failed' }
    }
}
