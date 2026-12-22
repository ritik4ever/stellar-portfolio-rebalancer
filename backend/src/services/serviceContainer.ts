import { RebalanceHistoryService } from './rebalanceHistory.js'
import { RiskManagementService } from './riskManagements.js'
import { databaseService } from './databaseService.js'
import { isRedisAvailable } from '../queue/connection.js'
import { ReflectorService } from './reflector.js'
import { logger } from '../utils/logger.js'

function parseOptionalNumber(raw: string | undefined): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Shared singletons owned by the container. Keys are listed in construction
 * order in {@link defaultServiceDefinitions}.
 */
export interface ServiceRegistry {
    riskManagementService: RiskManagementService
    rebalanceHistoryService: RebalanceHistoryService
    reflectorService: ReflectorService
}

export type ServiceName = keyof ServiceRegistry

export interface ServiceDefinition<K extends ServiceName = ServiceName> {
    name: K
    /** Receives only the services constructed before this one. */
    create(resolved: Partial<ServiceRegistry>): ServiceRegistry[K]
    /** Releases side effects (timers, listeners) started by `create`. */
    dispose?(instance: ServiceRegistry[K]): void
}

export type ServiceDefinitions = { [K in ServiceName]: ServiceDefinition<K> }[ServiceName][]

export class ServiceInitializationError extends Error {
    readonly service: ServiceName
    /** Services that were already constructed and have been disposed again. */
    readonly rolledBack: ServiceName[]

    constructor(service: ServiceName, rolledBack: ServiceName[], cause: unknown) {
        super(
            `Service container failed to initialize "${service}": ` +
            (cause instanceof Error ? cause.message : String(cause)),
            { cause }
        )
        this.name = 'ServiceInitializationError'
        this.service = service
        this.rolledBack = rolledBack
    }
}

function requireDependency<K extends ServiceName>(
    resolved: Partial<ServiceRegistry>,
    name: K,
    requiredBy: ServiceName
): ServiceRegistry[K] {
    const dependency = resolved[name]
    if (!dependency) {
        throw new Error(`"${requiredBy}" requires "${name}" to be constructed first`)
    }
    return dependency as ServiceRegistry[K]
}

/**
 * Construction order is the array order and is explicit on purpose: risk
 * management has no container dependencies; rebalance history must share that
 * risk instance (a second instance would keep its own circuit-breaker and
 * auto-pause state); the reflector goes last because its constructor starts a
 * cache-metrics interval that has to be stopped if anything later fails.
 */
export const defaultServiceDefinitions: ServiceDefinitions = [
    {
        name: 'riskManagementService',
        create: () => new RiskManagementService({
            var95: parseOptionalNumber(process.env.RISK_AUTOPAUSE_VAR95),
            cvar95: parseOptionalNumber(process.env.RISK_AUTOPAUSE_CVAR95),
            pauseDurationMs: parseOptionalNumber(process.env.RISK_AUTOPAUSE_DURATION_MS),
        }),
    },
    {
        name: 'rebalanceHistoryService',
        create: resolved => new RebalanceHistoryService(
            requireDependency(resolved, 'riskManagementService', 'rebalanceHistoryService')
        ),
    },
    {
        name: 'reflectorService',
        create: () => new ReflectorService(),
        dispose: instance => instance.stopCacheMetricsReporting?.(),
    },
]

export const SERVICE_INITIALIZATION_ORDER: readonly ServiceName[] =
    Object.freeze(defaultServiceDefinitions.map(d => d.name))

export interface ServiceContainer {
    /**
     * Constructs every service in order and memoizes the result. Repeated
     * calls return the same instances. If a constructor throws, services
     * built before it are disposed in reverse order, nothing is cached, and
     * a {@link ServiceInitializationError} is thrown so the next call starts
     * from a clean slate.
     */
    initialize(): ServiceRegistry
    /** Disposes initialized services in reverse order; a later `initialize()` rebuilds them. */
    dispose(): void
    isInitialized(): boolean
}

export function createServiceContainer(definitions: ServiceDefinitions = defaultServiceDefinitions): ServiceContainer {
    type Built = { definition: ServiceDefinition; instance: unknown }
    let registry: ServiceRegistry | null = null
    let built: Built[] = []
    let initializing = false

    function disposeInReverse(services: Built[]): void {
        for (const { definition, instance } of [...services].reverse()) {
            try {
                definition.dispose?.(instance as never)
            } catch (err) {
                logger.warn('[SERVICE-CONTAINER] Dispose failed', {
                    service: definition.name,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
    }

    return {
        initialize() {
            if (registry) return registry
            if (initializing) {
                throw new Error('Service container initialize() called re-entrantly from a service constructor')
            }
            initializing = true
            const resolved: Partial<ServiceRegistry> = {}
            const constructed: Built[] = []
            try {
                for (const definition of definitions) {
                    let instance: unknown
                    try {
                        instance = definition.create(resolved)
                    } catch (err) {
                        disposeInReverse(constructed)
                        const rolledBack = constructed.map(c => c.definition.name)
                        logger.error('[SERVICE-CONTAINER] Initialization failed', {
                            service: definition.name,
                            rolledBack,
                            error: err instanceof Error ? err.message : String(err),
                        })
                        throw new ServiceInitializationError(definition.name, rolledBack, err)
                    }
                    constructed.push({ definition: definition as ServiceDefinition, instance })
                    ;(resolved as Record<string, unknown>)[definition.name] = instance
                }
                built = constructed
                registry = resolved as ServiceRegistry
                return registry
            } finally {
                initializing = false
            }
        },
        dispose() {
            if (!registry) return
            disposeInReverse(built)
            built = []
            registry = null
        },
        isInitialized() {
            return registry !== null
        },
    }
}

export const serviceContainer = createServiceContainer()

const {
    riskManagementService,
    rebalanceHistoryService,
    reflectorService,
} = serviceContainer.initialize()

type DependencyStatus = 'ok' | 'degraded' | 'down'

interface DependencyHealth {
    status: DependencyStatus
    last_checked: string
    latency_ms: number
    details?: Record<string, unknown>
}

interface HealthSummary {
    status: 'healthy' | 'unhealthy'
    timestamp: string
    dependencies: Record<string, DependencyHealth>
}


async function checkDatabase(checkedAt: string): Promise<DependencyHealth> {
    const start = Date.now()
    try {
        const result = databaseService.getReadiness()
        return {
            status: result.ready ? 'ok' : 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { path: result.databasePath }
        }
    } catch (err) {
        return {
            status: 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { error: err instanceof Error ? err.message : String(err) }
        }
    }
}

async function checkRedis(checkedAt: string): Promise<DependencyHealth> {
    const start = Date.now()
    try {
        const available = await isRedisAvailable()
        return {
            status: available ? 'ok' : 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt
        }
    } catch (err) {
        return {
            status: 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { error: err instanceof Error ? err.message : String(err) }
        }
    }
}

async function checkSorobanRpc(checkedAt: string): Promise<DependencyHealth> {
    const start = Date.now()
    const rpcUrl = (
        process.env.SOROBAN_RPC_URL ||
        process.env.STELLAR_RPC_URL ||
        ((process.env.STELLAR_NETWORK || 'testnet').trim().toLowerCase() === 'mainnet'
            ? 'https://soroban-rpc.mainnet.stellar.gateway.fm'
            : 'https://soroban-testnet.stellar.org')
    ).trim()
    try {
        const resp = await fetch(rpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
            signal: AbortSignal.timeout(5000)
        })
        const body = await resp.json().catch(() => null) as { result?: { status?: string } } | null
        const healthy = resp.ok && body?.result?.status === 'healthy'
        return {
            status: healthy ? 'ok' : 'degraded',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { rpcUrl }
        }
    } catch (err) {
        return {
            status: 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { rpcUrl, error: err instanceof Error ? err.message : String(err) }
        }
    }
}

async function checkReflector(checkedAt: string): Promise<DependencyHealth> {
    const start = Date.now()
    try {
        const result = await reflectorService.testApiConnectivity()
        return {
            status: result.success ? 'ok' : 'degraded',
            latency_ms: Date.now() - start,
            last_checked: checkedAt
        }
    } catch (err) {
        return {
            status: 'down',
            latency_ms: Date.now() - start,
            last_checked: checkedAt,
            details: { error: err instanceof Error ? err.message : String(err) }
        }
    }
}

export async function buildDependencyHealthSummary(): Promise<HealthSummary> {
    const checkedAt = new Date().toISOString()

    const [database, redis, sorobanRpc, reflector] = await Promise.all([
        checkDatabase(checkedAt),
        checkRedis(checkedAt),
        checkSorobanRpc(checkedAt),
        checkReflector(checkedAt)
    ])

    const dependencies = { database, redis, sorobanRpc, reflector }
    const anyDown = Object.values(dependencies).some(d => d.status === 'down')

    return {
        status: anyDown ? 'unhealthy' : 'healthy',
        timestamp: checkedAt,
        dependencies
    }
}

export {
    riskManagementService,
    rebalanceHistoryService
}
