import { createHash } from 'node:crypto'
import type { RequestHandler, Response } from 'express'
import {
    dbClaimIdempotencyKey,
    dbCompleteIdempotencyClaim,
    dbGetIdempotencyResult,
    dbReleaseIdempotencyClaim
} from '../db/idempotencyDb.js'
import {
    getIdempotencyStoreStatus,
    redisGetIdempotencyResult,
    redisStoreIdempotencyResult
} from '../services/idempotencyRedisStore.js'
import { fail } from '../utils/apiResponse.js'
import { stableStringify } from '../utils/helpers.js'
import { logger } from '../utils/logger.js'

const IN_PROGRESS_RETRY_AFTER_SECONDS = 5

/** Reports which store served the request, without altering the replayed body. */
function setStoreStatusHeader(res: Response): void {
    res.set('Idempotency-Store-Status', getIdempotencyStoreStatus())
}

export const idempotencyMiddleware: RequestHandler = async (req, res, next) => {
    const key = req.headers['idempotency-key'] as string | undefined

    if (!key) return next()

    if (key.length < 1 || key.length > 255) {
        fail(res, 400, 'VALIDATION_ERROR', 'Idempotency-Key must be between 1 and 255 characters')
        return
    }

    const requestUser = req.user?.address
        ?? (req.headers['x-public-key'] as string | undefined)
        ?? 'anonymous'

    const scopedKey = `${requestUser}:${key}`

    const requestHash = createHash('sha256')
        .update(req.method)
        .update(req.path)
        .update(stableStringify(req.body ?? {}))
        .update(requestUser)
        .digest('hex')

    const existingRedis = await redisGetIdempotencyResult(scopedKey)
    let existing = existingRedis ?? dbGetIdempotencyResult(scopedKey)
    setStoreStatusHeader(res)

    let claimToken: string | undefined
    let inProgressHash: string | undefined
    if (!existing) {
        const claim = dbClaimIdempotencyKey(scopedKey, requestHash)
        if (claim.status === 'completed') existing = claim.record
        else if (claim.status === 'in_progress') inProgressHash = claim.requestHash
        else claimToken = claim.token
    }

    const storedHash = existing?.requestHash ?? inProgressHash
    if (storedHash !== undefined) {
        if (storedHash !== requestHash) {
            logger.warn('[IDEMPOTENCY] Key reuse with different payload', {
                key,
                method: req.method,
                path: req.path,
                user: requestUser,
                storedHash,
                newHash: requestHash,
            })
            fail(
                res,
                409,
                'CONFLICT',
                'Idempotency-Key already used with a different request payload',
                { idempotencyKey: key, reason: 'Payload hash mismatch' }
            )
            return
        }
        if (!existing) {
            res.set('Idempotency-Key', key)
            res.set('Retry-After', String(IN_PROGRESS_RETRY_AFTER_SECONDS))
            fail(
                res,
                409,
                'CONFLICT',
                'A request with this Idempotency-Key is still being processed',
                { idempotencyKey: key, reason: 'Request in progress' }
            )
            return
        }
        res.set('Idempotency-Replayed', 'true')
        res.set('Idempotency-Key', key)
        res.status(existing.statusCode).json(JSON.parse(existing.responseBody))
        return
    }

    const releaseClaim = () => {
        if (!claimToken) return
        const token = claimToken
        claimToken = undefined
        try {
            dbReleaseIdempotencyClaim(scopedKey, token)
        } catch {
            // The lease expires on its own
        }
    }

    // Responses sent without res.json() are never recorded, so free the key.
    let jsonSent = false
    res.once('finish', () => {
        if (!jsonSent) releaseClaim()
    })

    const originalJson = res.json.bind(res)
    res.json = (body: unknown) => {
        jsonSent = true
        try {
            // If storing throws, the claim stays and keeps blocking duplicates
            // until its lease expires. Redis is written only by the execution
            // that won the database, so the two stores cannot disagree.
            const token = claimToken
            claimToken = undefined
            if (token && dbCompleteIdempotencyClaim(
                scopedKey, token, requestHash, req.method, req.path, res.statusCode, body
            )) {
                void redisStoreIdempotencyResult(
                    scopedKey, requestHash, req.method, req.path, res.statusCode, body
                ).catch(() => undefined)
            }
        } catch {
            // Never fail the actual request due to idempotency storage errors
        }
        res.set('Idempotency-Key', key)
        return originalJson(body)
    }

    next()
}
