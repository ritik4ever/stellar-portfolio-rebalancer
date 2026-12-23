import jwt from 'jsonwebtoken'
import { WebSocket, WebSocketServer } from 'ws'
import {
  hashTokenForRevocation,
  tokenRevocationService,
} from '../services/tokenRevocation.js'
import { initRobustWebSocket } from '../services/websocket.service.js'
import { verifyAccessTokenForWebSocketAsync } from '../middleware/requireJwt.js'

describe('Revocation propagation', () => {
  const secret = 'test-secret-key-at-least-32-characters-long'

  beforeEach(() => {
    process.env.JWT_SECRET = secret
    tokenRevocationService._resetForTest()
  })

  test('disconnects active WebSocket session on token revocation with no duplicate close effects', async () => {
    const wss = new WebSocketServer({ port: 0 })
    initRobustWebSocket(wss)
    const port = (wss.address() as { port: number }).port

    const token = jwt.sign({ sub: 'GTESTUSER1', type: 'access' }, secret, { expiresIn: 900 })
    const tokenHash = hashTokenForRevocation(token)

    const client = new WebSocket(`ws://127.0.0.1:${port}?token=${token}`)
    const closeEvents: number[] = []
    client.on('close', (code) => closeEvents.push(code))

    await new Promise<void>((resolve) => client.on('open', () => resolve()))

    // Revoke twice to verify idempotency / no duplicate disconnect effects.
    const ttl = 900
    await tokenRevocationService.addRevokedToken(tokenHash, ttl)
    await tokenRevocationService.addRevokedToken(tokenHash, ttl)

    await new Promise<void>((resolve) => {
      if (client.readyState === WebSocket.CLOSED) return resolve()
      client.once('close', () => resolve())
    })

    expect(closeEvents).toEqual([1008])
    wss.close()
  })

  test('evicts stale cache entry on revocation and blocks subsequent verification', async () => {
    const token = jwt.sign({ sub: 'GTESTUSER2', type: 'access' }, secret, { expiresIn: 900 })
    const tokenHash = hashTokenForRevocation(token)

    // Seed a stale "not revoked" cache entry.
    tokenRevocationService._seedCacheForTest({ tokenHash, revoked: false, ttlMs: 60_000 })
    expect((await verifyAccessTokenForWebSocketAsync(token)).ok).toBe(true)

    await tokenRevocationService.addRevokedToken(tokenHash, 900)
    const after = await verifyAccessTokenForWebSocketAsync(token)
    expect(after.ok).toBe(false)
    if (!after.ok) expect(after.reason).toBe('revoked')
  })
})
