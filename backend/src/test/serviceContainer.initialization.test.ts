import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type {
    ServiceDefinitions,
    ServiceInitializationError as ServiceInitializationErrorType,
} from '../services/serviceContainer.js'

/**
 * SPR-2026-482: a dependency throwing during construction must not leave
 * half-started side effects behind, must not cache a partial registry, and a
 * retry must build exactly one set of services (no duplicated timers or
 * split risk state).
 *
 * The real service classes are replaced with mocks so the container is
 * exercised without a database, Redis or network access.
 */

const events: string[] = []
const failures = { risk: 0, history: 0, reflector: 0 }
const activeIntervals = new Set<number>()
let nextIntervalId = 1

vi.mock('../services/riskManagements.js', () => ({
    RiskManagementService: class {
        readonly id = Symbol('risk')
        constructor() {
            events.push('create:risk')
            if (failures.risk > 0) {
                failures.risk--
                throw new Error('asset registry unavailable')
            }
        }
    },
}))

vi.mock('../services/rebalanceHistory.js', () => ({
    RebalanceHistoryService: class {
        readonly riskService: unknown
        constructor(riskService?: unknown) {
            events.push('create:history')
            if (failures.history > 0) {
                failures.history--
                throw new Error('history store unavailable')
            }
            this.riskService = riskService
        }
    },
}))

vi.mock('../services/reflector.js', () => ({
    ReflectorService: class {
        private interval: number | null = null
        constructor() {
            events.push('create:reflector')
            if (failures.reflector > 0) {
                failures.reflector--
                throw new Error('oracle config invalid')
            }
            this.interval = nextIntervalId++
            activeIntervals.add(this.interval)
        }
        stopCacheMetricsReporting() {
            events.push('dispose:reflector')
            if (this.interval !== null) activeIntervals.delete(this.interval)
            this.interval = null
        }
    },
}))

vi.mock('../queue/connection.js', () => ({
    isRedisAvailable: vi.fn().mockResolvedValue(false),
}))

vi.mock('../services/databaseService.js', () => ({
    databaseService: { getReadiness: () => ({ ready: true, databasePath: ':memory:' }) },
}))

// Every test re-imports the real container after vi.resetModules(); the first
// import is a cold load of the service modules and can exceed the 5s default.
vi.setConfig({ testTimeout: 30_000 })

beforeEach(() => {
    events.length = 0
    failures.risk = 0
    failures.history = 0
    failures.reflector = 0
    activeIntervals.clear()
    vi.resetModules()
})

afterEach(() => {
    vi.resetModules()
})

async function loadContainerModule() {
    return import('../services/serviceContainer.js')
}

describe('service container initialization order', () => {
    it('constructs services in the documented dependency order', async () => {
        const mod = await loadContainerModule()

        expect(mod.SERVICE_INITIALIZATION_ORDER).toEqual([
            'riskManagementService',
            'rebalanceHistoryService',
            'reflectorService',
        ])
        expect(events).toEqual(['create:risk', 'create:history', 'create:reflector'])
    })

    it('wires rebalance history to the shared risk instance exported by the module', async () => {
        const mod = await loadContainerModule()
        const registry = mod.serviceContainer.initialize()

        expect(registry.riskManagementService).toBe(mod.riskManagementService)
        expect(registry.rebalanceHistoryService).toBe(mod.rebalanceHistoryService)
        expect((mod.rebalanceHistoryService as unknown as { riskService: unknown }).riskService)
            .toBe(mod.riskManagementService)
    })

    it('memoizes the registry so repeated initialize() calls do not duplicate side effects', async () => {
        const mod = await loadContainerModule()
        const first = mod.serviceContainer.initialize()
        const second = mod.serviceContainer.initialize()

        expect(second).toBe(first)
        expect(events.filter(e => e === 'create:reflector')).toHaveLength(1)
        expect(activeIntervals.size).toBe(1)
    })
})

describe('dependency throwing during construction', () => {
    it('fails the module import with an error naming the service when the first dependency throws', async () => {
        failures.risk = 1

        const error = await loadContainerModule().catch((err: unknown) => err) as ServiceInitializationErrorType
        expect(error).toBeInstanceOf(Error)
        expect(error.name).toBe('ServiceInitializationError')
        expect(error.service).toBe('riskManagementService')
        expect(error.rolledBack).toEqual([])
        expect(error.message).toContain('asset registry unavailable')
        // Nothing after the failing dependency was constructed.
        expect(events).toEqual(['create:risk'])
        expect(activeIntervals.size).toBe(0)
    })

    it('recovers on restart: a fresh module load after a failed one builds one clean set of services', async () => {
        failures.risk = 1
        await expect(loadContainerModule()).rejects.toThrow(/riskManagementService/)

        // Simulate a process restart (supervisor / Docker restart policy).
        vi.resetModules()
        events.length = 0
        const mod = await loadContainerModule()

        expect(mod.serviceContainer.isInitialized()).toBe(true)
        expect(events).toEqual(['create:risk', 'create:history', 'create:reflector'])
        expect(activeIntervals.size).toBe(1)
    })
})

describe('createServiceContainer rollback and retry', () => {
    it('disposes services constructed before the failure in reverse order and caches nothing', async () => {
        const { createServiceContainer, ServiceInitializationError } = await loadContainerModule()
        events.length = 0
        const disposed: string[] = []
        let failNext = true

        const definitions = [
            { name: 'riskManagementService', create: () => ({ tag: 'risk' }), dispose: () => { disposed.push('risk') } },
            { name: 'rebalanceHistoryService', create: () => ({ tag: 'history' }), dispose: () => { disposed.push('history') } },
            {
                name: 'reflectorService',
                create: () => {
                    if (failNext) {
                        failNext = false
                        throw new Error('delayed oracle config rejected')
                    }
                    return { tag: 'reflector' }
                },
            },
        ] as unknown as ServiceDefinitions

        const container = createServiceContainer(definitions)

        let caught: unknown
        try {
            container.initialize()
        } catch (err) {
            caught = err
        }
        expect(caught).toBeInstanceOf(ServiceInitializationError)
        expect((caught as ServiceInitializationErrorType).service).toBe('reflectorService')
        expect((caught as ServiceInitializationErrorType).rolledBack)
            .toEqual(['riskManagementService', 'rebalanceHistoryService'])
        expect((caught as Error).cause).toBeInstanceOf(Error)
        expect(disposed).toEqual(['history', 'risk'])
        expect(container.isInitialized()).toBe(false)

        // Retry after the transient failure clears builds a complete registry.
        const registry = container.initialize()
        expect(container.isInitialized()).toBe(true)
        expect(Object.keys(registry)).toEqual([
            'riskManagementService',
            'rebalanceHistoryService',
            'reflectorService',
        ])
        // No further disposals happened on the successful retry.
        expect(disposed).toEqual(['history', 'risk'])
    })

    it('stops the real reflector interval when a later step fails, so a retry does not leave two timers running', async () => {
        const { createServiceContainer, defaultServiceDefinitions } = await loadContainerModule()
        activeIntervals.clear()
        let failAfterReflector = true

        const reflector = defaultServiceDefinitions.find(d => d.name === 'reflectorService')!

        const container = createServiceContainer([
            reflector,
            {
                // A dependency registered after the reflector that fails once.
                name: 'rebalanceHistoryService',
                create: () => {
                    if (failAfterReflector) {
                        failAfterReflector = false
                        throw new Error('late dependency failed')
                    }
                    return {} as never
                },
            },
        ] as ServiceDefinitions)

        expect(() => container.initialize()).toThrow(/late dependency failed/)
        expect(activeIntervals.size).toBe(0)

        container.initialize()
        expect(activeIntervals.size).toBe(1)
    })

    it('keeps rolling back when a dispose hook itself throws', async () => {
        const { createServiceContainer } = await loadContainerModule()
        const disposed: string[] = []

        const container = createServiceContainer([
            { name: 'riskManagementService', create: () => ({}), dispose: () => { disposed.push('risk') } },
            { name: 'rebalanceHistoryService', create: () => ({}), dispose: () => { throw new Error('dispose boom') } },
            { name: 'reflectorService', create: () => { throw new Error('ctor boom') } },
        ] as unknown as ServiceDefinitions)

        expect(() => container.initialize()).toThrow(/ctor boom/)
        expect(disposed).toEqual(['risk'])
    })

    it('rejects a dependency that is requested before it has been constructed', async () => {
        const { createServiceContainer, defaultServiceDefinitions } = await loadContainerModule()
        const history = defaultServiceDefinitions.find(d => d.name === 'rebalanceHistoryService')!
        const risk = defaultServiceDefinitions.find(d => d.name === 'riskManagementService')!

        const container = createServiceContainer([history, risk] as ServiceDefinitions)

        expect(() => container.initialize()).toThrow(/requires "riskManagementService" to be constructed first/)
        expect(container.isInitialized()).toBe(false)
    })

    it('refuses re-entrant initialization from inside a constructor', async () => {
        const { createServiceContainer } = await loadContainerModule()
        const holder: { container?: ReturnType<typeof createServiceContainer> } = {}

        holder.container = createServiceContainer([
            { name: 'riskManagementService', create: () => { holder.container!.initialize(); return {} } },
        ] as unknown as ServiceDefinitions)

        expect(() => holder.container!.initialize()).toThrow(/re-entrantly/)
        expect(holder.container.isInitialized()).toBe(false)
    })

    it('dispose() tears services down in reverse order and allows a clean re-initialize', async () => {
        const { createServiceContainer } = await loadContainerModule()
        const log: string[] = []
        let builds = 0

        const container = createServiceContainer([
            { name: 'riskManagementService', create: () => { builds++; log.push('create:risk'); return {} }, dispose: () => { log.push('dispose:risk') } },
            { name: 'reflectorService', create: () => { log.push('create:reflector'); return {} }, dispose: () => { log.push('dispose:reflector') } },
        ] as unknown as ServiceDefinitions)

        const first = container.initialize()
        container.dispose()
        container.dispose() // idempotent
        const second = container.initialize()

        expect(second).not.toBe(first)
        expect(builds).toBe(2)
        expect(log).toEqual([
            'create:risk', 'create:reflector',
            'dispose:reflector', 'dispose:risk',
            'create:risk', 'create:reflector',
        ])
    })
})
