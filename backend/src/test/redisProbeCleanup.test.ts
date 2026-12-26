import { afterEach, describe, expect, it, vi } from 'vitest'

const client = vi.hoisted(() => ({
    on: vi.fn(),
    connect: vi.fn(async () => undefined),
    ping: vi.fn(async () => 'PONG'),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn()
}))

vi.mock('ioredis', () => ({ default: vi.fn(function () { return client }) }))

import { redisProbe } from '../queue/connection.js'

describe('redisProbe connection cleanup', () => {
    afterEach(() => { vi.clearAllMocks() })

    it('closes the client when PING is rejected after connecting', async () => {
        client.ping.mockRejectedValueOnce(new Error('NOPERM'))
        expect(await redisProbe.isAvailable()).toBe(false)
        expect(client.quit).not.toHaveBeenCalled()
        expect(client.disconnect).toHaveBeenCalledTimes(1)
    })

    it('closes the client after a successful probe', async () => {
        expect(await redisProbe.isAvailable()).toBe(true)
        expect(client.disconnect).toHaveBeenCalledTimes(1)
    })
})
