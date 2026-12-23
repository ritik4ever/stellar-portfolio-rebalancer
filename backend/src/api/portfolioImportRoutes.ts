import type { Request, Response } from 'express'
import { Router } from 'express'

import { StellarService } from '../services/stellar.js'
import { logger } from '../utils/logger.js'
import { ok, fail } from '../utils/apiResponse.js'
import { buildAllocationsFromAnyPayload } from '../services/portfolioImportService.js'
import { failValidation, redactCorrelationId } from './bulkImportValidation.js'

const stellarService = new StellarService()

export const portfolioImportRouter = Router()

function resolveRedactedCorrelationId(req: Request, res: Response): string {
  const headerVal = res.getHeader('X-Correlation-Id')
  const fromRes = Array.isArray(headerVal) ? headerVal[0] : headerVal
  const raw =
    (typeof fromRes === 'string' && fromRes) ||
    (typeof req.requestId === 'string' && req.requestId) ||
    (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id']) ||
    undefined
  return redactCorrelationId(raw)
}

// POST /api/v1/portfolio/import
portfolioImportRouter.post('/', async (req: Request, res: Response) => {
  const correlationId = resolveRedactedCorrelationId(req, res)

  try {
    const contentType = (req.headers['content-type'] ?? '').toString()

    const { allocations, validationError } = await buildAllocationsFromAnyPayload({
      body: req.body,
      contentType,
    })

    if (!allocations) {
      logger.warn('[WARN] Bulk portfolio import rejected', {
        correlationId,
        errorCount: validationError?.errors.length ?? 1,
      })
      if (validationError) return failValidation(res, validationError, correlationId)
      return fail(res, 400, 'VALIDATION_ERROR', 'Invalid import payload', { correlationId })
    }

    const userAddress = (req.user as any)?.address ?? (req.body?.userAddress as string | undefined)
    if (!userAddress || typeof userAddress !== 'string' || userAddress.trim().length === 0) {
      return fail(res, 400, 'VALIDATION_ERROR', 'userAddress is required', { correlationId })
    }

    const slippageTolerance = Number(req.body?.slippageTolerance ?? req.body?.slippageTolerancePercent ?? 1)
    const strategy = typeof req.body?.strategy === 'string' ? req.body.strategy : 'threshold'
    const strategyConfig =
      req.body?.strategyConfig && typeof req.body.strategyConfig === 'object'
        ? req.body.strategyConfig
        : {}
    const threshold = Number(req.body?.threshold ?? 5)

    const portfolioId = await stellarService.createPortfolio(
      userAddress,
      allocations,
      Number.isFinite(threshold) ? threshold : 5,
      Number.isFinite(slippageTolerance) ? slippageTolerance : 1,
      strategy,
      strategyConfig,
      typeof req.body?.name === 'string' ? req.body.name : undefined,
      typeof req.body?.description === 'string' ? req.body.description : undefined,
    )

    logger.info('[INFO] Bulk portfolio import accepted', {
      correlationId,
      assetCount: Object.keys(allocations).length,
    })

    return ok(
      res,
      {
        portfolioId,
        status: 'created',
        correlationId,
        acceptedAllocations: allocations,
      },
      { status: 201 },
    )
  } catch (error) {
    logger.error('[ERROR] Bulk portfolio import failed', {
      correlationId,
      errorName: error instanceof Error ? error.name : 'Error',
    })
    const msg =
      process.env.NODE_ENV === 'test'
        ? error instanceof Error
          ? error.message
          : String(error)
        : 'Bulk import failed'
    return fail(res, 500, 'INTERNAL_ERROR', msg, { correlationId })
  }
})
