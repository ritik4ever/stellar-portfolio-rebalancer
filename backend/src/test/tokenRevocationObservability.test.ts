import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { getRequestContext, runWithRequestContext } from '../utils/requestContext.js'

const mocks = vi.hoisted(() => ({
    available: vi.fn(), set: vi.fn(), exists: vi.fn(), on: vi.fn(), quit: vi.fn(),
    info: vi.fn(), warn: vi.fn(),
}))
vi.mock('ioredis', () => ({ default: class {
    set = mocks.set
    exists = mocks.exists
    on = mocks.on
    quit = mocks.quit
} }))
vi.mock('../queue/connection.js', () => ({ REDIS_URL: 'redis://unused', isRedisAvailable: mocks.available }))
vi.mock('../config/redisConnectionOptions.js', () => ({ getRedisClientOptions: () => ({}) }))
vi.mock('../utils/logger.js', () => ({ logger: { info: mocks.info, warn: mocks.warn } }))
import { tokenRevocationService as service } from '../services/tokenRevocation.js'

const events = () => [...mocks.info.mock.calls, ...mocks.warn.mock.calls].map(([fields]) => fields)
const operations = () => events().filter(e => e.scope !== 'store')

beforeEach(() => {
    vi.resetAllMocks()
    service._resetForTest()
    mocks.available.mockResolvedValue(true)
    mocks.set.mockResolvedValue('OK')
    mocks.exists.mockResolvedValue(0)
})

describe('revocation propagation observability', () => {
    it.each(['token', 'user'] as const)('records successful %s persistence and rejection', async scope => {
        if (scope === 'token') await service.addRevokedToken('private-subject', 1.2)
        else await service.revokeAllForUser('private-subject')
        mocks.exists.mockResolvedValue(1)
        expect(await (scope === 'token' ? service.isRevoked('private-subject') : service.isUserRevoked('private-subject'))).toBe(true)
        expect(operations()).toEqual([
            expect.objectContaining({ outcome: 'success', operation: 'write', scope, store: 'redis' }),
            expect.objectContaining({ outcome: 'rejected', operation: 'check', scope, store: 'redis' }),
        ])
        expect(mocks.set).toHaveBeenCalledWith(
            `revoked_${scope}:private-subject`, scope === 'token' ? '1' : 'all', 'EX', scope === 'token' ? 2 : 604800,
        )
    })

    it.each(['token', 'user'] as const)('reports stale cache without false success when a %s write fails', async scope => {
        mocks.set.mockRejectedValue(new Error('Bearer secret-session tokenHash=secret cookie=private'))
        if (scope === 'token') await service.addRevokedToken('secret-token', 30)
        else await service.revokeAllForUser('secret-user')
        expect(operations()).toEqual([expect.objectContaining({ outcome: 'cache_stale', scope, operation: 'write', store: 'redis' })])
        expect(JSON.stringify(events())).not.toContain('secret')
        expect(await (scope === 'token' ? service.isRevoked('secret-token') : service.isUserRevoked('secret-user'))).toBe(false)
    })

    it.each(['token', 'user'] as const)('reports stale %s reads while preserving the fallback result', async scope => {
        mocks.exists.mockRejectedValue(new Error('sensitive Redis key'))
        expect(await (scope === 'token' ? service.isRevoked('private') : service.isUserRevoked('private'))).toBe(false)
        expect(operations()).toEqual([expect.objectContaining({ outcome: 'cache_stale', scope, operation: 'check', store: 'redis' })])
    })

    it('identifies process-local fallback success and rejection without claiming Redis propagation', async () => {
        mocks.available.mockResolvedValue(false)
        await service.addRevokedToken('private-token', 30)
        await service.revokeAllForUser('private-user')
        expect(await service.isRevoked('private-token')).toBe(true)
        expect(await service.isUserRevoked('private-user')).toBe(true)
        expect(await service.isRevoked('other')).toBe(false)
        expect(operations()).toHaveLength(4)
        expect(operations().every(e => e.store === 'memory')).toBe(true)
        expect(mocks.set).not.toHaveBeenCalled()
    })

    it('uses a stable bounded redacted correlation and shields the logger context mixin', async () => {
        const raw = 'Bearer secret-bearer; session=secret-session; token=secret-token; jti=secret-jti; cookie=secret-cookie'
        const contexts: unknown[] = []
        mocks.info.mockImplementation(() => contexts.push(getRequestContext()))
        mocks.warn.mockImplementation(() => contexts.push(getRequestContext()))
        await runWithRequestContext({ correlationId: raw, requestId: raw }, async () => {
            await service.addRevokedToken(raw, 1)
            mocks.exists.mockResolvedValue(1)
            await service.isRevoked(raw)
            expect(getRequestContext()).toEqual({ correlationId: raw, requestId: raw })
        })
        const expected = `rev-${createHash('sha256').update(raw).digest('hex')}`
        expect(events().every(e => e.correlation_id === expected)).toBe(true)
        expect(expected).toMatch(/^rev-[a-f0-9]{64}$/)
        expect(contexts.every(c => JSON.stringify(c) === JSON.stringify({ correlationId: expected }))).toBe(true)
        expect(JSON.stringify({ events: events(), contexts })).not.toMatch(/secret-|Bearer|cookie=/)
    })

    it('creates an opaque correlation outside HTTP context and emits no rejection for an allowed check', async () => {
        await service.addRevokedToken('private', 30)
        await service.addRevokedToken('private', 30)
        const writes = operations()
        expect(writes[0].correlation_id).toMatch(/^rev-[a-f0-9]{64}$/)
        expect(writes[0].correlation_id).not.toBe(writes[1].correlation_id)
        expect(await service.isRevoked('private')).toBe(false)
        expect(operations()).toHaveLength(2)
    })

    it('does not expose initialization or transport error contents', async () => {
        mocks.available.mockRejectedValueOnce(new Error('redis://user:secret-password@host'))
        await service.init()
        service._resetForTest()
        await service.init()
        mocks.on.mock.calls[0][1](new Error('token=secret-token cookie=secret-cookie'))
        expect(events()).toContainEqual(expect.objectContaining({ outcome: 'unavailable', operation: 'transport' }))
        expect(JSON.stringify(events())).not.toMatch(/secret|redis:\/\//)
    })
})
