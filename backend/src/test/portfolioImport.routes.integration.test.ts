import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import express from 'express'
import type { Express } from 'express'
import cors from 'cors'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

async function createApp(): Promise<Express> {
  const app = express()
  app.use(cors({ origin: true, credentials: true }))
  app.use(express.json({ limit: '10mb' }))
  app.use(express.text({ type: 'text/csv' }))
  app.set('trust proxy', 1)

  const { portfolioRouter } = await import('../api/routes.js') as any
  app.use('/api/v1', portfolioRouter)

  return app
}

describe('Portfolio Import Route Integration', () => {
  let app: Express
  let testDbPath: string

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    const testDir = join(tmpdir(), `stellar-import-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(testDir, { recursive: true })
    testDbPath = join(testDir, 'test.db')
    process.env.DB_PATH = testDbPath
    app = await createApp()
  }, 60000)

  afterAll(() => {
    if (existsSync(testDbPath)) {
      try { rmSync(testDbPath, { force: true }) } catch {}
    }
    delete process.env.DB_PATH
  })

  it('POST /api/v1/portfolio/import responds with no route collisions', async () => {
    const res = await request(app)
      .post('/api/v1/portfolio/import')
      .send({
        userAddress: 'GIMPORTTEST123456789ABCDEF',
        allocations: [
          { asset: 'XLM', allocation_pct: 60 },
          { asset: 'USDC', allocation_pct: 40 },
        ],
      })

    expect([200, 201, 400, 500]).toContain(res.status)
    if (res.status === 400) {
      expect(res.body.error).toBeDefined()
    }
  })

  it('POST /api/v1/portfolio/import returns validation errors for bad payload', async () => {
    const res = await request(app)
      .post('/api/v1/portfolio/import')
      .send({
        userAddress: 'GIMPORTTEST123456789ABCDEF',
        allocations: [
          { asset: 'XLM', allocation_pct: 60 },
          { asset: 'USDC', allocation_pct: 30 },
        ],
      })

    expect(res.status).toBe(400)
    expect(res.body.error).toBeDefined()
  })

  it('POST /api/v1/portfolio/import rejects missing userAddress', async () => {
    const res = await request(app)
      .post('/api/v1/portfolio/import')
      .send({
        allocations: [
          { asset: 'XLM', allocation_pct: 60 },
          { asset: 'USDC', allocation_pct: 40 },
        ],
      })

    expect(res.status).toBe(400)
  })

  it('existing portfolio CRUD routes remain unaffected', async () => {
    const res = await request(app)
      .post('/api/v1/portfolio')
      .send({
        userAddress: 'GIMPORTTEST123456789ABCDEF',
        allocations: { XLM: 60, USDC: 40 },
        threshold: 5,
      })

    expect([200, 201]).toContain(res.status)
    expect(res.body.success).toBe(true)
  })

  it('POST /api/v1/portfolio/import rejects repeated assets with conflicting issuer IDs with structured boundary response', async () => {
    const res = await request(app)
      .post('/api/v1/portfolio/import')
      .send({
        userAddress: 'GIMPORTTEST123456789ABCDEF',
        allocations: [
          { asset: 'USDC', allocation_pct: 30, issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
          { asset: 'USDC', allocation_pct: 20, issuer: 'GDIFFERENTISSUER1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234' },
          { asset: 'XLM', allocation_pct: 50 },
        ],
      })

    expect(res.status).toBe(400)
    expect(res.body.success).toBe(false)
    expect(res.body.code).toBe('VALIDATION_ERROR')
    expect(Array.isArray(res.body.errors)).toBe(true)
    expect(res.body.errors.some((e: any) => e.field === 'issuer')).toBe(true)
    expect(res.body.meta).toMatchObject({ totalRows: 3 })
  })

  describe('authority enforcement when AUTH_ENABLED=true', () => {
    const JWT_SECRET = 'test-jwt-secret-with-at-least-32-characters-12345'
    const OWNER_ADDRESS = 'GOWNER1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890ABCD'
    const OTHER_ADDRESS = 'GOTHER1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890ABCD'

    function signAccessToken(sub: string): string {
      return jwt.sign({ sub, type: 'access' }, JWT_SECRET, { expiresIn: '1h' })
    }

    it('rejects unauthenticated requests with 401', async () => {
      const prevAuth = process.env.AUTH_ENABLED
      const prevSecret = process.env.JWT_SECRET
      process.env.AUTH_ENABLED = 'true'
      process.env.JWT_SECRET = JWT_SECRET
      try {
        const res = await request(app)
          .post('/api/v1/portfolio/import')
          .send({
            userAddress: OWNER_ADDRESS,
            allocations: [
              { asset: 'XLM', allocation_pct: 60 },
              { asset: 'USDC', allocation_pct: 40 },
            ],
          })

        expect(res.status).toBe(401)
      } finally {
        if (prevAuth === undefined) delete process.env.AUTH_ENABLED
        else process.env.AUTH_ENABLED = prevAuth
        if (prevSecret === undefined) delete process.env.JWT_SECRET
        else process.env.JWT_SECRET = prevSecret
      }
    })

    it('rejects importing into another account with 403 FORBIDDEN', async () => {
      const prevAuth = process.env.AUTH_ENABLED
      const prevSecret = process.env.JWT_SECRET
      process.env.AUTH_ENABLED = 'true'
      process.env.JWT_SECRET = JWT_SECRET
      try {
        const token = signAccessToken(OWNER_ADDRESS)
        const res = await request(app)
          .post('/api/v1/portfolio/import')
          .set('Authorization', `Bearer ${token}`)
          .send({
            userAddress: OTHER_ADDRESS,
            allocations: [
              { asset: 'XLM', allocation_pct: 60 },
              { asset: 'USDC', allocation_pct: 40 },
            ],
          })

        expect(res.status).toBe(403)
        expect(res.body.error?.code ?? res.body.code).toBe('FORBIDDEN')
      } finally {
        if (prevAuth === undefined) delete process.env.AUTH_ENABLED
        else process.env.AUTH_ENABLED = prevAuth
        if (prevSecret === undefined) delete process.env.JWT_SECRET
        else process.env.JWT_SECRET = prevSecret
      }
    })

    it('allows authenticated owner to import their own portfolio and returns atomic allocations', async () => {
      const prevAuth = process.env.AUTH_ENABLED
      const prevSecret = process.env.JWT_SECRET
      process.env.AUTH_ENABLED = 'true'
      process.env.JWT_SECRET = JWT_SECRET
      try {
        const token = signAccessToken(OWNER_ADDRESS)
        const res = await request(app)
          .post('/api/v1/portfolio/import')
          .set('Authorization', `Bearer ${token}`)
          .send({
            userAddress: OWNER_ADDRESS,
            allocations: [
              { asset: 'XLM', allocation_pct: 60 },
              { asset: 'USDC', allocation_pct: 40 },
            ],
          })

        expect(res.status).toBe(201)
        expect(res.body.success).toBe(true)
        expect(res.body.data?.allocations).toEqual({ XLM: 60, USDC: 40 })
      } finally {
        if (prevAuth === undefined) delete process.env.AUTH_ENABLED
        else process.env.AUTH_ENABLED = prevAuth
        if (prevSecret === undefined) delete process.env.JWT_SECRET
        else process.env.JWT_SECRET = prevSecret
      }
    })
  })
})
