import type { Request, Response } from 'express'
import { Router } from 'express'

import { StellarService } from '../services/stellar.js'
import { portfolioStorage } from '../services/portfolioStorage.js'
import { logger } from '../utils/logger.js'
import { ok, fail } from '../utils/apiResponse.js'
import { buildAllocationsFromAnyPayload } from '../services/portfolioImportService.js'
import { requireJwtWhenEnabled } from '../middleware/requireJwt.js'

import { failValidation } from './bulkImportValidation.js'


const stellarService = new StellarService()

export const portfolioImportRouter = Router()

// POST /api/v1/portfolio/import
// Accepts JSON or CSV.
// JSON examples:
//   { "allocations": [ { "asset": "USDC", "allocation_pct": 50 }, ... ] }
//   [ { "asset": "USDC", "allocation_pct": 50 }, ... ]
//
// CSV examples (headers required):
//   asset,allocation_pct\nUSDC,50\nXLM,50
portfolioImportRouter.post('/', requireJwtWhenEnabled, async (req: Request, res: Response) => {
  try {
    // Enforce account authority before processing or mutating any portfolio state.
    const authenticatedAddress = req.user?.address
    const bodyUserAddress = typeof req.body?.userAddress === 'string' ? req.body.userAddress.trim() : undefined
    if (authenticatedAddress && bodyUserAddress && bodyUserAddress !== authenticatedAddress) {
      return fail(res, 403, 'FORBIDDEN', 'You can only import portfolios for your own account')
    }

    // Determine content-type + body type.
    const contentType = (req.headers['content-type'] ?? '').toString()

    // If content-type is text/csv we might receive string (if upstream doesn't parse).
    // If json, req.body is parsed by express.json().
    // Parse + validate.
    const { allocations, validationError } = await buildAllocationsFromAnyPayload({
      body: req.body,
      contentType,
    })

    if (!allocations) {
      if (validationError) return failValidation(res, validationError)
      return fail(res, 400, 'VALIDATION_ERROR', 'Invalid import payload')
    }

    const parsedAllocations = allocations

    // Create new portfolio.
    // Task spec: endpoint creates a new portfolio from imported allocations.
    // For threshold/slippage/strategy, reuse existing createPortfolio defaults.
    const userAddress = authenticatedAddress ?? bodyUserAddress
    if (!userAddress || userAddress.length === 0) {
      return fail(res, 400, 'VALIDATION_ERROR', 'userAddress is required')
    }

    const slippageTolerance = Number(req.body?.slippageTolerance ?? req.body?.slippageTolerancePercent ?? 1)
    const strategy = typeof req.body?.strategy === 'string' ? req.body.strategy : 'threshold'
    const strategyConfig = (req.body?.strategyConfig && typeof req.body.strategyConfig === 'object') ? req.body.strategyConfig : {}
    const threshold = Number(req.body?.threshold ?? 5)

    const portfolioId = await stellarService.createPortfolio(
      userAddress,
      parsedAllocations,
      Number.isFinite(threshold) ? threshold : 5,
      Number.isFinite(slippageTolerance) ? slippageTolerance : 1,
      strategy,
      strategyConfig,
      typeof req.body?.name === 'string' ? req.body.name : undefined,
      typeof req.body?.description === 'string' ? req.body.description : undefined
    )

    return ok(res, { portfolioId, status: 'created', allocations: parsedAllocations }, { status: 201 })
  } catch (error) {
    logger.error('[ERROR] Bulk portfolio import failed', { error })
    const msg = process.env.NODE_ENV === 'test' ? (error instanceof Error ? error.message : String(error)) : 'Bulk import failed'
    return fail(res, 500, 'INTERNAL_ERROR', msg)
  }
})

