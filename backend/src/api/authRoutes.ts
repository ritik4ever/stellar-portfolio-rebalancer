import { Router, Request, Response } from 'express'
import {
    getAuthConfig,
    issueTokens,
    rotateRefreshToken,
    logout,
    revokeDeviceSession,
    issueChallenge,
    authenticateWalletSignature,
    getRecentAuthAuditEvents
} from '../services/authService.js'
import { createChallenge, verifyChallenge, InvalidSignatureError } from '../services/stellarAuthService.js'
import { requireJwt } from '../middleware/requireJwt.js'
import { authRateLimiter } from '../middleware/rateLimit.js'
import { validateRequest } from '../middleware/validate.js'
import { challengeSchema, loginSchema, refreshTokenSchema, logoutSchema, logoutAllSchema } from './validation.js'
import { ok, fail } from '../utils/apiResponse.js'
import { getErrorMessage } from '../utils/helpers.js'
import type { RefreshTokenMetadata } from '../types/index.js'

function extractMetadata(req: Request): RefreshTokenMetadata {
  return {
    device: req.headers['x-device-id'] as string | undefined,
    platform: req.headers['x-platform'] as string | undefined,
    userAgent: req.headers['user-agent'] as string | undefined,
    ipAddress: req.ip,
  }
}

const router = Router()

/**
 * Issue a one-time challenge nonce that the client must sign with their
 * Stellar wallet private key.
 *
 * POST /api/auth/challenge
 * Body: { address: string }
 * Response: { challenge: string }  — sign this exact string (UTF-8) with the wallet
 */
router.post('/challenge', validateRequest(challengeSchema, 400), async (req: Request, res: Response) => {
    try {
        const config = getAuthConfig()
        if (!config.enabled) {
            return fail(res, 503, 'SERVICE_UNAVAILABLE', 'JWT auth not configured (set JWT_SECRET)')
        }
        const address = req.body?.address
        if (!address || typeof address !== 'string' || !address.trim()) {
            return fail(res, 400, 'VALIDATION_ERROR', 'address is required')
        }
        const challenge = issueChallenge(address.trim())
        return ok(res, { challenge })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

/**
 * Complete wallet-signed challenge authentication and receive JWT tokens.
 *
 * POST /api/auth/login
 * Body: { address: string, signature: string }
 *   address   — Stellar public key (G…)
 *   signature — base64-encoded Ed25519 signature over the challenge string
 *               returned by POST /api/auth/challenge
 */
router.post('/login', validateRequest(loginSchema, 400), async (req: Request, res: Response) => {
    try {
        const config = getAuthConfig()
        if (!config.enabled) {
            return fail(res, 503, 'SERVICE_UNAVAILABLE', 'JWT auth not configured (set JWT_SECRET)')
        }
        const address = req.body?.address
        const signature = req.body?.signature
        if (!address || typeof address !== 'string' || !address.trim()) {
            return fail(res, 400, 'VALIDATION_ERROR', 'address is required')
        }
        if (!signature || typeof signature !== 'string' || !signature.trim()) {
            return fail(res, 400, 'VALIDATION_ERROR', 'signature is required — request a challenge first via POST /auth/challenge')
        }
        const trimmed = address.trim()
        const metadata = extractMetadata(req)
        const tokens = await authenticateWalletSignature(
            trimmed,
            signature.trim(),
            () => issueTokens(trimmed, metadata),
        )
        if (!tokens) {
            return fail(res, 401, 'UNAUTHORIZED', 'Invalid or expired signature — request a new challenge and sign it with your wallet')
        }
        return ok(res, {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresIn: tokens.expiresIn,
            refreshExpiresIn: tokens.refreshExpiresIn
        })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

router.post('/refresh', validateRequest(refreshTokenSchema, 400), async (req: Request, res: Response) => {
    try {
        const config = getAuthConfig()
        if (!config.enabled) {
            return fail(res, 503, 'SERVICE_UNAVAILABLE', 'JWT auth not configured')
        }
        const { refreshToken } = req.body
        const result = await rotateRefreshToken(refreshToken)
        if (result.status === 'unknown') {
            // The rotation may or may not have committed. Tell the client to retry
            // after a delay instead of treating the token as revoked.
            const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000))
            res.setHeader('Retry-After', String(retryAfterSec))
            return fail(
                res,
                409,
                'REFRESH_STATE_UNKNOWN',
                'Refresh outcome is not known yet. Retry after the indicated delay or sign in again.',
                { reason: result.reason, retryAfterMs: result.retryAfterMs },
            )
        }
        if (result.status === 'rejected') {
            return fail(res, 401, 'UNAUTHORIZED', 'Invalid or expired refresh token', {
                reason: result.reason,
            })
        }
        const tokens = result.tokens
        return ok(res, {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresIn: tokens.expiresIn,
            refreshExpiresIn: tokens.refreshExpiresIn
        })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

router.post('/logout', requireJwt, validateRequest(logoutSchema), async (req: Request, res: Response) => {
    try {
        const refreshToken = req.body?.refreshToken
        const address = req.user?.address
        await logout(refreshToken, address)
        return ok(res, { message: 'Logged out' })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

router.post('/logout-all', requireJwt, validateRequest(logoutAllSchema), async (req: Request, res: Response) => {
    try {
        const address = req.user!.address
        const bodyAddress = req.body?.address
        if (bodyAddress && typeof bodyAddress === 'string' && bodyAddress.trim() !== address) {
            return fail(res, 403, 'FORBIDDEN', 'Address mismatch')
        }
        await logout(undefined, address)
        return ok(res, { message: 'Logged out' })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

// ── Stellar challenge-response authentication ────────────────────────────────

/**
 * POST /api/auth/challenge
 * Body: { address: string }  — Stellar G-address
 * Returns: { nonce: string }  — sign this with your Stellar private key
 */
router.post('/challenge', authRateLimiter, (req: Request, res: Response) => {
    try {
        const address = req.body?.address
        if (!address || typeof address !== 'string' || !address.trim()) {
            return fail(res, 400, 'VALIDATION_ERROR', 'address is required')
        }
        const nonce = createChallenge(address.trim())
        return ok(res, { nonce })
    } catch (error) {
        const msg = getErrorMessage(error)
        if (msg.includes('Invalid Stellar address')) {
            return fail(res, 400, 'VALIDATION_ERROR', msg)
        }
        return fail(res, 500, 'INTERNAL_ERROR', msg)
    }
})

/**
 * POST /api/auth/verify
 * Body: { address: string, signature: string }
 *   signature = base64(Keypair.sign(Buffer.from(nonce, 'utf8')))
 * Returns: { accessToken, refreshToken, expiresIn, refreshExpiresIn }
 *
 * Example (curl):
 *   nonce=$(curl -s -X POST .../auth/challenge -d '{"address":"G..."}' | jq -r .data.nonce)
 *   sig=$(node -e "const {Keypair}=require('@stellar/stellar-sdk'); const kp=Keypair.fromSecret('S...'); console.log(kp.sign(Buffer.from('$nonce')).toString('base64'))")
 *   curl -X POST .../auth/verify -d "{\"address\":\"G...\",\"signature\":\"$sig\"}"
 */
router.post('/verify', authRateLimiter, async (req: Request, res: Response) => {
    try {
        const { address, signature } = req.body ?? {}
        if (!address || typeof address !== 'string') {
            return fail(res, 400, 'VALIDATION_ERROR', 'address is required')
        }
        if (!signature || typeof signature !== 'string') {
            return fail(res, 400, 'VALIDATION_ERROR', 'signature is required')
        }
        const tokens = await verifyChallenge(address.trim(), signature.trim())
        return ok(res, tokens)
    } catch (error) {
        if (error instanceof InvalidSignatureError) {
            return fail(res, 401, 'UNAUTHORIZED', error.message)
        }
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

router.delete('/sessions/:tokenId', requireJwt, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.address
        const { tokenId } = req.params
        const result = await revokeDeviceSession(userId, tokenId)
        if (!result.success) {
            if (result.reason === 'not_found') return fail(res, 404, 'NOT_FOUND', 'Session not found')
            return fail(res, 403, 'FORBIDDEN', 'Session belongs to a different user')
        }
        return ok(res, { message: 'Session revoked' })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

/**
 * Return a compact view of recent auth events: sign-ins, refreshes, and revocations.
 * GET /api/auth/audit
 */
router.get('/audit', requireJwt, async (req: Request, res: Response) => {
    try {
        const events = getRecentAuthAuditEvents()
        return ok(res, { events })
    } catch (error) {
        return fail(res, 500, 'INTERNAL_ERROR', getErrorMessage(error))
    }
})

export const authRouter = router
