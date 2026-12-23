/**
 * OpenAPI 3.0 specification for Stellar Portfolio Rebalancer API.
 * Served at /api-docs via Swagger UI.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const spec: Record<string, any> = {
    openapi: '3.1.0',
    info: {
        title: 'Stellar Portfolio Rebalancer API',
        description: 'Intelligent portfolio rebalancing service for the Stellar ecosystem using Reflector oracles. Create portfolios, fetch prices, execute rebalances, and manage risk.',
        version: '1.0.0',
        contact: {
            name: 'API Support',
            url: 'https://github.com/your-username/stellar-portfolio-rebalancer',
        },
        license: { name: 'MIT', url: 'https://opensource.org/licenses/MIT' },
    },
    servers: [
        { url: 'http://localhost:3000', description: 'Development' },
        { url: '/', description: 'Current host' },
    ],
    tags: [
        { name: 'Health', description: 'Health and root' },
        { name: 'Portfolio', description: 'Portfolio CRUD and rebalancing' },
        { name: 'Rebalance history', description: 'Rebalance event history' },
        { name: 'Risk', description: 'Risk metrics and checks' },
        { name: 'Prices & market', description: 'Price feeds and market data' },
        { name: 'Auto-rebalancer', description: 'Automatic rebalancing service' },
        { name: 'System', description: 'System status' },
        { name: 'Notifications', description: 'Notification preferences' },
        { name: 'Queue', description: 'BullMQ queue health' },
        { name: 'Debug', description: 'Debug endpoints (when enabled)' },
    ],
    paths: {
        '/': {
            get: {
                tags: ['Health'],
                summary: 'Root',
                description: 'API info and feature flags.',
                responses: {
                    '200': {
                        description: 'API info',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        message: { type: 'string', example: 'Stellar Portfolio Rebalancer API' },
                                        status: { type: 'string', example: 'running' },
                                        version: { type: 'string', example: '1.0.0' },
                                        timestamp: { type: 'string', format: 'date-time' },
                                        features: { type: 'object' },
                                        endpoints: { type: 'object' },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        '/health': {
            get: {
                tags: ['Health'],
                summary: 'Health check',
                description: 'Lightweight liveness probe for process-up checks.',
                responses: {
                    '200': {
                        description: 'Process is up',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        status: { type: 'string', example: 'ok' },
                                        timestamp: { type: 'string', format: 'date-time' },
                                        uptimeSeconds: { type: 'integer', example: 42 },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        '/ready': {
            get: {
                tags: ['Health'],
                summary: 'Readiness check',
                description: 'Deep readiness probe covering database, Redis/queues, workers, indexer, and auto-rebalancer startup.',
                responses: {
                    '200': {
                        description: 'System is ready to serve traffic',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        status: { type: 'string', example: 'ready' },
                                        timestamp: { type: 'string', format: 'date-time' },
                                        uptimeSeconds: { type: 'integer', example: 42 },
                                        checks: { type: 'object' },
                                    },
                                },
                            },
                        },
                    },
                    '503': {
                        description: 'System is not ready to serve traffic',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        status: { type: 'string', example: 'not_ready' },
                                        timestamp: { type: 'string', format: 'date-time' },
                                        uptimeSeconds: { type: 'integer', example: 42 },
                                        checks: { type: 'object' },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        '/api/rebalance/history': {
            get: {
                tags: ['Rebalance history'],
                summary: 'Get rebalance history',
                description: 'List rebalance events, optionally filtered by portfolio and source.',
                parameters: [
                    { name: 'portfolioId', in: 'query', schema: { type: 'string' }, description: 'Filter by portfolio ID' },
                    { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Max items' },
                    { name: 'source', in: 'query', schema: { type: 'string', enum: ['offchain', 'simulated', 'onchain'] } },
                    { name: 'startTimestamp', in: 'query', schema: { type: 'string', format: 'date-time' } },
                    { name: 'endTimestamp', in: 'query', schema: { type: 'string', format: 'date-time' } },
                    { name: 'syncOnChain', in: 'query', schema: { type: 'boolean' }, description: 'Sync on-chain indexer once before query' },
                ],
                responses: {
                    '200': {
                        description: 'History list',
                        content: {
                            'application/json': {
                                schema: { $ref: '#/components/schemas/ApiEnvelope' },
                                example: {
                                    success: true,
                                    data: { history: [], portfolioId: null, filters: {} },
                                    error: null,
                                    timestamp: '2025-01-01T00:00:00.000Z',
                                    meta: { count: 0 },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            post: {
                tags: ['Rebalance history'],
                summary: 'Record rebalance event',
                description: 'Record a new rebalance event (idempotent).',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['portfolioId', 'trigger', 'trades', 'gasUsed', 'status'],
                                properties: {
                                    portfolioId: { type: 'string' },
                                    trigger: { type: 'string' },
                                    trades: { type: 'integer', minimum: 0 },
                                    gasUsed: { type: 'string' },
                                    status: { type: 'string', enum: ['completed', 'failed', 'pending'] },
                                    isAutomatic: { type: 'boolean' },
                                    eventSource: { type: 'string', enum: ['offchain', 'simulated', 'onchain'] },
                                },
                            },
                            example: {
                                portfolioId: 'pf-123',
                                trigger: 'manual',
                                trades: 2,
                                gasUsed: '0.05 XLM',
                                status: 'completed',
                                isAutomatic: false,
                            },
                        },
                    },
                },
                responses: {
                    '200': { description: 'Event recorded', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/rebalance/history/sync-onchain': {
            post: {
                tags: ['Rebalance history'],
                summary: 'Sync on-chain history',
                description: 'Trigger a one-time sync of on-chain rebalance events. Admin only.',
                security: [{ adminAuth: [] }],
                responses: {
                    '200': { description: 'Sync result', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/rebalance/summary/{portfolioId}': {
            get: {
                tags: ['Rebalance history'],
                summary: 'Get rebalance readiness summary',
                description: 'Single-call summary of all preconditions for manual rebalance: system readiness, drift, slippage, risk, and data freshness. Provides actionable guidance before execution.',
                parameters: [{ name: 'portfolioId', in: 'path', required: true, schema: { type: 'string' }, description: 'Portfolio ID to check' }],
                responses: {
                    '200': {
                        description: 'Readiness summary with all preconditions',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                timestamp: { type: 'string', format: 'date-time' },
                                                readiness: {
                                                    type: 'object',
                                                    properties: {
                                                        systemReady: { type: 'boolean' },
                                                        canExecute: { type: 'boolean' },
                                                        status: { type: 'string', enum: ['ready', 'not_ready'] },
                                                        checks: { type: 'object' }
                                                    }
                                                },
                                                drift: {
                                                    type: 'object',
                                                    properties: {
                                                        needsRebalance: { type: 'boolean' },
                                                        maxDriftPercent: { type: 'number' },
                                                        threshold: { type: 'number' },
                                                        exceedsThreshold: { type: 'boolean' }
                                                    }
                                                },
                                                slippage: {
                                                    type: 'object',
                                                    properties: {
                                                        maxSlippagePercent: { type: 'number' },
                                                        estimatedSlippageBps: { type: 'integer' }
                                                    }
                                                },
                                                risk: {
                                                    type: 'object',
                                                    properties: {
                                                        allowed: { type: 'boolean' },
                                                        reasonCode: { type: 'string' },
                                                        overallRiskLevel: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
                                                        alerts: { type: 'array' }
                                                    }
                                                },
                                                dataFreshness: {
                                                    type: 'object',
                                                    properties: {
                                                        ageSeconds: { type: 'integer' },
                                                        isStale: { type: 'boolean' },
                                                        priceCount: { type: 'integer' }
                                                    }
                                                }
                                            }
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                        meta: {
                                            type: 'object',
                                            properties: {
                                                canExecute: { type: 'boolean' },
                                                needsRebalance: { type: 'boolean' },
                                                riskLevel: { type: 'string' }
                                            }
                                        }
                                    }
                                },
                                example: {
                                    success: true,
                                    data: {
                                        portfolioId: 'pf-123',
                                        readiness: { systemReady: true, canExecute: true, status: 'ready' },
                                        drift: { needsRebalance: true, maxDriftPercent: 6.2, threshold: 5, exceedsThreshold: true },
                                        slippage: { maxSlippagePercent: 1, estimatedSlippageBps: 100 },
                                        risk: { allowed: true, reasonCode: 'OK', overallRiskLevel: 'low', alerts: [] },
                                        dataFreshness: { ageSeconds: 45, isStale: false, priceCount: 4 }
                                    },
                                    meta: { canExecute: true, needsRebalance: true, riskLevel: 'low' }
                                }
                            }
                        }
                    },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } }
                }
            }
        },
        '/api/portfolio': {
            post: {
                tags: ['Portfolio'],
                summary: 'Create portfolio',
                description: 'Create a new portfolio with target allocations and threshold. Allocations must sum to 100%.',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['userAddress', 'allocations', 'threshold'],
                                properties: {
                                    userAddress: { type: 'string', description: 'Stellar account address' },
                                    allocations: {
                                        type: 'object',
                                        additionalProperties: { type: 'number' },
                                        description: 'Target weights per asset (e.g. { "XLM": 40, "BTC": 30, "USDC": 30 }), must sum to 100',
                                    },
                                    threshold: { type: 'number', minimum: 1, maximum: 50, description: 'Rebalance threshold %' },
                                    slippageTolerance: { type: 'number', minimum: 0.1, maximum: 5, default: 1, description: 'Slippage tolerance %' },
                                },
                            },
                            example: {
                                userAddress: 'GABC...',
                                allocations: { XLM: 40, BTC: 30, USDC: 30 },
                                threshold: 5,
                                slippageTolerance: 1,
                            },
                        },
                    },
                },
                responses: {
                    '201': {
                        description: 'Portfolio created',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                status: { type: 'string', example: 'created' },
                                                mode: { type: 'string', enum: ['demo', 'onchain'] },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get portfolio',
                description: 'Fetch a portfolio by ID.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        description: 'Portfolio',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolio: { $ref: '#/components/schemas/Portfolio' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            put: {
                tags: ['Portfolio'],
                summary: 'Update portfolio',
                description: 'Update portfolio metadata and allocations with optimistic concurrency control and persistence boundary handling.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['version'],
                                properties: {
                                    version: { type: 'integer', description: 'Expected portfolio version for optimistic locking', example: 1 },
                                    allocations: { type: 'object', additionalProperties: { type: 'number' }, example: { XLM: 60, USDC: 40 } },
                                    threshold: { type: 'number', minimum: 0.1, maximum: 50, example: 5 },
                                    name: { type: 'string', nullable: true, example: 'Core rebalance holdings' },
                                    description: { type: 'string', nullable: true, example: 'Updated targets' },
                                },
                            },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'Portfolio updated successfully',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolio: { $ref: '#/components/schemas/Portfolio' },
                                                committedVersion: { type: 'integer', example: 2 },
                                                executionState: { type: 'string', enum: ['idle', 'rebalancing', 'completed', 'failed'], example: 'idle' },
                                                result: { type: 'string', enum: ['committed', 'conflict_rebalancing', 'conflict_version', 'not_found', 'validation_error'], example: 'committed' },
                                                decision: { $ref: '#/components/schemas/AllocationEditDecision' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '409': { description: 'Version conflict or active rebalance in flight', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/allocations': {
            put: {
                tags: ['Portfolio'],
                summary: 'Update portfolio allocations at service boundary',
                description: 'Specify and implement an allocation edit during rebalance at the service boundary. Documents committed portfolio version and execution state with a stable result code.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                $ref: '#/components/schemas/UpdateAllocationsRequest',
                            },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'Allocations updated successfully',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolio: { $ref: '#/components/schemas/Portfolio' },
                                                decision: { $ref: '#/components/schemas/AllocationEditDecision' },
                                                committedVersion: { type: 'integer', example: 2 },
                                                executionState: { type: 'string', enum: ['idle', 'rebalancing', 'completed', 'failed'], example: 'idle' },
                                                result: { type: 'string', enum: ['committed', 'conflict_rebalancing', 'conflict_version', 'not_found', 'validation_error'], example: 'committed' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '409': { description: 'Conflict: active rebalance in flight or stale expectedVersion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '422': { description: 'Schema validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            patch: {
                tags: ['Portfolio'],
                summary: 'Patch portfolio allocations at service boundary',
                description: 'Alias for PUT /api/portfolio/{id}/allocations with boundary handling.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                $ref: '#/components/schemas/UpdateAllocationsRequest',
                            },
                        },
                    },
                },
                responses: {
                    '200': { description: 'Allocations updated successfully' },
                    '400': { description: 'Validation error' },
                    '404': { description: 'Portfolio not found' },
                    '409': { description: 'Conflict' },
                    '422': { description: 'Schema validation error' },
                    '500': { description: 'Internal error' },
                },
            },
        },
        '/api/portfolios': {
            get: {
                tags: ['Portfolio'],
                summary: 'List all portfolios',
                description: 'Get all portfolios, optionally filtered by user address query parameter.',
                parameters: [
                    { name: 'userAddress', in: 'query', required: false, schema: { type: 'string' } },
                    { name: 'address', in: 'query', required: false, schema: { type: 'string' } },
                    { name: 'search', in: 'query', required: false, schema: { type: 'string' } },
                    { name: 'cursor', in: 'query', required: false, schema: { type: 'string' }, description: 'Opaque pagination cursor from previous nextCursor' },
                    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 20 } },
                    { name: 'include_archived', in: 'query', required: false, schema: { type: 'boolean', default: false } },
                ],
                responses: {
                    '200': {
                        description: 'Paginated list of portfolios',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolios: {
                                                    type: 'array',
                                                    items: { $ref: '#/components/schemas/Portfolio' },
                                                },
                                                limit: { type: 'integer' },
                                                cursor: { type: 'string', nullable: true },
                                                nextCursor: { type: 'string', nullable: true },
                                                count: { type: 'integer' },
                                                total: { type: 'integer' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation or cursor error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/clone': {
            post: {
                tags: ['Portfolio'],
                summary: 'Clone portfolio',
                description: 'Create a new portfolio cloning the allocations, threshold, and strategy of an existing portfolio.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    required: false,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    name: { type: 'string', description: 'Optional new name for cloned portfolio' },
                                },
                            },
                        },
                    },
                },
                responses: {
                    '201': {
                        description: 'Portfolio cloned',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                portfolio: { $ref: '#/components/schemas/Portfolio' },
                                                status: { type: 'string', example: 'created' },
                                                mode: { type: 'string', enum: ['demo', 'onchain'] },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/user/{address}/portfolios': {
            get: {
                tags: ['Portfolio'],
                summary: 'List user portfolios',
                description: 'Get all portfolios for a Stellar address. When JWT auth is enabled, only the authenticated user (token subject) may list portfolios for their own address. In demo mode, public-by-address listing is allowed only when ALLOW_PUBLIC_USER_PORTFOLIOS_IN_DEMO is enabled.',
                parameters: [{ name: 'address', in: 'path', required: true, schema: { type: 'string' } }],
                security: [{ adminAuth: [] }],
                responses: {
                    '200': {
                        description: 'List of portfolios',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: { portfolios: { type: 'array', items: { $ref: '#/components/schemas/Portfolio' } } },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '403': { description: 'Forbidden', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolios/summary': {
            get: {
                tags: ['Portfolio'],
                summary: 'Multi-portfolio dashboard summary',
                description: 'Get a compact summary of every portfolio belonging to one address in a single request, instead of one call per portfolio. Prices are read once from the oracle cache and shared across every portfolio in the response. Returns an empty array when the address has no portfolios. When JWT auth is enabled, only the authenticated user (token subject) may summarise their own address.',
                parameters: [{ name: 'userAddress', in: 'query', required: true, schema: { type: 'string' }, description: 'Stellar address whose portfolios are summarised.' }],
                security: [{ adminAuth: [] }],
                responses: {
                    '200': {
                        description: 'Portfolio summaries',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolios: {
                                                    type: 'array',
                                                    items: { $ref: '#/components/schemas/PortfolioSummary' },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '403': { description: 'Forbidden', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '422': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/rebalance-plan': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get rebalance plan',
                description: 'Get the full read-only rebalance plan, including per-asset buy/sell amounts, estimated fees, estimated slippage, projected allocations, and current prices. This endpoint does not execute trades.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        description: 'Plan data',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                totalValue: { type: 'number' },
                                                maxSlippagePercent: { type: 'number' },
                                                estimatedSlippageBps: { type: 'integer' },
                                                estimatedFees: {
                                                    type: 'object',
                                                    properties: {
                                                        xlm: { type: 'number' },
                                                        usd: { type: 'number' },
                                                        perTradeXlm: { type: 'number' },
                                                        tradeCount: { type: 'integer' },
                                                    },
                                                },
                                                assets: {
                                                    type: 'array',
                                                    items: {
                                                        type: 'object',
                                                        properties: {
                                                            asset: { type: 'string' },
                                                            action: { type: 'string', enum: ['buy', 'sell', 'hold'] },
                                                            currentBalance: { type: 'number' },
                                                            currentValue: { type: 'number' },
                                                            currentAllocationPercent: { type: 'number' },
                                                            targetAllocationPercent: { type: 'number' },
                                                            targetValue: { type: 'number' },
                                                            driftPercent: { type: 'number' },
                                                            buyAmount: { type: 'number' },
                                                            sellAmount: { type: 'number' },
                                                            tradeValue: { type: 'number' },
                                                            projectedBalance: { type: 'number' },
                                                            projectedValue: { type: 'number' },
                                                            projectedAllocationPercent: { type: 'number' },
                                                            price: { type: 'number' },
                                                        },
                                                    },
                                                },
                                                projectedAllocations: { type: 'object', additionalProperties: { type: 'number' } },
                                                prices: { type: 'object', additionalProperties: { $ref: '#/components/schemas/PriceData' } },
                                                priceFeedMeta: { type: 'object' },
                                                boundary: {
                                                    type: 'object',
                                                    description: 'Stable decision for this plan. Trades are in sorted asset order and quoteSnapshot is the single quote captured for the plan.',
                                                    properties: {
                                                        result: { type: 'string', enum: ['no_trades_needed', 'trades_required'] },
                                                        reasonCode: { type: 'string', enum: ['WITHIN_EVERY_THRESHOLD', 'DRIFT_EXCEEDS_THRESHOLD', 'TRADES_REQUIRED'] },
                                                        reason: { type: 'string' },
                                                        withinEveryThreshold: { type: 'boolean' },
                                                        thresholdPercent: { type: 'number' },
                                                        maxDriftPercent: { type: 'number' },
                                                        trades: {
                                                            type: 'array',
                                                            items: {
                                                                type: 'object',
                                                                properties: {
                                                                    asset: { type: 'string' },
                                                                    action: { type: 'string', enum: ['buy', 'sell'] },
                                                                    amount: { type: 'number' },
                                                                    value: { type: 'number' },
                                                                },
                                                            },
                                                        },
                                                        quoteSnapshot: { type: 'object' },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/rebalance/dry-run': {
            post: {
                tags: ['Portfolio'],
                summary: 'Dry-run rebalance',
                description: 'Return the full rebalance plan without executing trades. This dry-run performs no database writes and makes no contract call; use POST /api/portfolio/{id}/rebalance for live execution.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        description: 'Dry-run plan data. The response data schema is identical to GET /api/portfolio/{id}/rebalance-plan.',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                totalValue: { type: 'number' },
                                                maxSlippagePercent: { type: 'number' },
                                                estimatedSlippageBps: { type: 'integer' },
                                                estimatedFees: {
                                                    type: 'object',
                                                    properties: {
                                                        xlm: { type: 'number' },
                                                        usd: { type: 'number' },
                                                        perTradeXlm: { type: 'number' },
                                                        tradeCount: { type: 'integer' },
                                                    },
                                                },
                                                assets: {
                                                    type: 'array',
                                                    items: {
                                                        type: 'object',
                                                        properties: {
                                                            asset: { type: 'string' },
                                                            action: { type: 'string', enum: ['buy', 'sell', 'hold'] },
                                                            currentBalance: { type: 'number' },
                                                            currentValue: { type: 'number' },
                                                            currentAllocationPercent: { type: 'number' },
                                                            targetAllocationPercent: { type: 'number' },
                                                            targetValue: { type: 'number' },
                                                            driftPercent: { type: 'number' },
                                                            buyAmount: { type: 'number' },
                                                            sellAmount: { type: 'number' },
                                                            tradeValue: { type: 'number' },
                                                            projectedBalance: { type: 'number' },
                                                            projectedValue: { type: 'number' },
                                                            projectedAllocationPercent: { type: 'number' },
                                                            price: { type: 'number' },
                                                        },
                                                    },
                                                },
                                                projectedAllocations: { type: 'object', additionalProperties: { type: 'number' } },
                                                prices: { type: 'object', additionalProperties: { $ref: '#/components/schemas/PriceData' } },
                                                priceFeedMeta: { type: 'object' },
                                                boundary: {
                                                    type: 'object',
                                                    description: 'Stable decision for this plan. Trades are in sorted asset order and quoteSnapshot is the single quote captured for the plan.',
                                                    properties: {
                                                        result: { type: 'string', enum: ['no_trades_needed', 'trades_required'] },
                                                        reasonCode: { type: 'string', enum: ['WITHIN_EVERY_THRESHOLD', 'DRIFT_EXCEEDS_THRESHOLD', 'TRADES_REQUIRED'] },
                                                        reason: { type: 'string' },
                                                        withinEveryThreshold: { type: 'boolean' },
                                                        thresholdPercent: { type: 'number' },
                                                        maxDriftPercent: { type: 'number' },
                                                        trades: {
                                                            type: 'array',
                                                            items: {
                                                                type: 'object',
                                                                properties: {
                                                                    asset: { type: 'string' },
                                                                    action: { type: 'string', enum: ['buy', 'sell'] },
                                                                    amount: { type: 'number' },
                                                                    value: { type: 'number' },
                                                                },
                                                            },
                                                        },
                                                        quoteSnapshot: { type: 'object' },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/v1/portfolio/import': {
            post: {
                tags: ['Portfolio'],
                summary: 'Bulk import portfolio allocations',
                description:
                    'Imports JSON or CSV target allocations atomically. Returns accepted allocations with a redacted correlationId on 201, or row-level validation errors on 400.',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['userAddress', 'allocations'],
                                properties: {
                                    userAddress: { type: 'string', example: 'GTESTIMPORT123456789ABCDEF' },
                                    allocations: {
                                        oneOf: [
                                            {
                                                type: 'array',
                                                items: {
                                                    type: 'object',
                                                    required: ['asset', 'allocation_pct'],
                                                    properties: {
                                                        asset: { type: 'string', example: 'XLM' },
                                                        allocation_pct: { type: 'number', example: 60 },
                                                    },
                                                },
                                            },
                                            { type: 'object', additionalProperties: { type: 'number' } },
                                        ],
                                    },
                                    threshold: { type: 'number', default: 5 },
                                    slippageTolerance: { type: 'number', default: 1 },
                                    strategy: { type: 'string', default: 'threshold' },
                                },
                            },
                        },
                        'text/csv': {
                            schema: { type: 'string', example: 'asset,allocation_pct\nXLM,60\nUSDC,40\n' },
                        },
                    },
                },
                responses: {
                    '201': {
                        description: 'Portfolio imported',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                status: { type: 'string', example: 'created' },
                                                correlationId: { type: 'string', example: 'corr-ok-100' },
                                                acceptedAllocations: {
                                                    type: 'object',
                                                    additionalProperties: { type: 'number' },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    '400': {
                        description: 'Validation error',
                        content: {
                            'application/json': {
                                schema: { $ref: '#/components/schemas/BulkImportValidationError' },
                            },
                        },
                    },
                    '500': {
                        description: 'Internal error',
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
                    },
                },
            },
        },
        '/api/portfolio/{id}/rebalance': {
            post: {
                tags: ['Portfolio'],
                summary: 'Execute rebalance',
                description: 'Run rebalance for a portfolio. May return 409 if rebalance already in progress.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    options: {
                                        type: 'object',
                                        properties: {
                                            simulateOnly: { type: 'boolean' },
                                            ignoreSafetyChecks: { type: 'boolean' },
                                            slippageOverrides: { type: 'object', additionalProperties: { type: 'number' } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'Rebalance result',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                result: { $ref: '#/components/schemas/RebalanceResult' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Bad request (e.g. risk blocked)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '409': { description: 'Rebalance already in progress', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/analytics': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get portfolio analytics',
                description: 'Time-series analytics for the portfolio.',
                parameters: [
                    { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'days', in: 'query', schema: { type: 'integer', default: 30 } },
                ],
                responses: {
                    '200': { description: 'Analytics data', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/{id}/performance-summary': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get performance summary',
                description: 'Aggregate performance metrics for the portfolio.',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { description: 'Performance summary', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/portfolio/tax-report': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get tax report',
                description:
                    'Realized gain/loss tax report for a tax year. Lots are matched using the selected ' +
                    'cost-basis method (FIFO by default). `format=turbotax` returns a TurboTax-importable ' +
                    'CSV with the columns: Currency Name, Purchase Date, Cost Basis, Date Sold, Proceeds.',
                parameters: [
                    { name: 'year', in: 'query', schema: { type: 'integer', minimum: 2000, maximum: 2100, description: 'Tax year (defaults to the current year)' } },
                    { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'csv', 'turbotax'], default: 'json' } },
                    { name: 'costBasisMethod', in: 'query', schema: { type: 'string', enum: ['fifo', 'lifo', 'hifo'], default: 'fifo', description: 'Lot-matching method used to determine cost basis' } },
                ],
                responses: {
                    '200': {
                        description: 'Tax report summary (JSON) or CSV download (format=csv or format=turbotax)',
                        content: {
                            'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } },
                            'text/csv': { schema: { type: 'string' } },
                        },
                    },
                    '400': { description: 'Invalid year or costBasisMethod', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/risk/metrics/{portfolioId}': {
            get: {
                tags: ['Risk'],
                summary: 'Get risk metrics',
                description: 'Risk analysis and recommendations for a portfolio.',
                parameters: [{ name: 'portfolioId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        description: 'Risk metrics and recommendations',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                riskMetrics: { $ref: '#/components/schemas/RiskMetrics' },
                                                recommendations: { type: 'array', items: { type: 'object' } },
                                                circuitBreakers: { type: 'object' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/risk/check/{portfolioId}': {
            get: {
                tags: ['Risk'],
                summary: 'Check risk (rebalance allowed?)',
                description: 'Whether rebalancing is allowed based on risk conditions.',
                parameters: [{ name: 'portfolioId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        description: 'Risk check result',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                portfolioId: { type: 'string' },
                                                allowed: { type: 'boolean' },
                                                reason: { type: 'string', nullable: true },
                                                alerts: { type: 'array' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/prices': {
            get: {
                tags: ['Prices & market'],
                summary: 'Get current prices',
                description: 'Current asset prices (XLM, BTC, ETH, USDC, etc.) from Reflector/CoinGecko. The boundary field documents price provenance and an explicit rejection reason when Reflector does not quote one asset.',
                responses: {
                    '200': {
                        description: 'Price map, feed metadata, and boundary decision',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                prices: { type: 'object', additionalProperties: { $ref: '#/components/schemas/PriceData' } },
                                                feedMeta: { type: 'object' },
                                                boundary: {
                                                    type: 'object',
                                                    properties: {
                                                        result: { type: 'string', enum: ['accepted', 'partial', 'rejected'] },
                                                        reasonCode: { type: 'string', enum: ['FULL_REFLECTOR_COVERAGE', 'MISSING_REFLECTOR_QUOTE_FALLBACK', 'MISSING_REFLECTOR_QUOTE_REJECTED', 'MULTIPLE_NON_REFLECTOR_QUOTES', 'NO_PRICES'] },
                                                        reason: { type: 'string' },
                                                        provenance: { type: 'object' },
                                                        rejection: { type: 'object', nullable: true },
                                                        quoteSnapshot: { type: 'object' },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '503': { description: 'Price feeds unavailable', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/prices/ohlcv': {
            get: {
                tags: ['Prices & market'],
                summary: 'Get OHLCV candles',
                description: 'Returns OHLCV (open, high, low, close) candles computed from stored price snapshots. Missing intervals are filled with the previous close. Results are cached for 10 minutes.',
                parameters: [
                    { name: 'asset', in: 'query', required: true, schema: { type: 'string', example: 'XLM' }, description: 'Asset symbol, e.g. XLM, BTC, ETH, USDC' },
                    { name: 'interval', in: 'query', required: true, schema: { type: 'string', enum: ['1h', '4h', '1d'] }, description: 'Candle interval' },
                    { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date-time' }, description: 'Start of time range (ISO 8601)' },
                    { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date-time' }, description: 'End of time range (ISO 8601)' },
                ],
                responses: {
                    '200': {
                        description: 'OHLCV candle array',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                asset: { type: 'string' },
                                                interval: { type: 'string' },
                                                candles: {
                                                    type: 'array',
                                                    items: {
                                                        type: 'object',
                                                        properties: {
                                                            timestamp: { type: 'number', description: 'Unix ms of interval start' },
                                                            open: { type: 'number' },
                                                            high: { type: 'number' },
                                                            low: { type: 'number' },
                                                            close: { type: 'number' },
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '503': { description: 'Database unavailable', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/prices/enhanced': {
            get: {
                tags: ['Prices & market'],
                summary: 'Get enhanced prices',
                description: 'Prices with risk analysis and volatility level.',
                responses: {
                    '200': {
                        description: 'Enhanced price data',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                prices: { type: 'object', additionalProperties: { type: 'object' } },
                                                riskAlerts: { type: 'array' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/market/{asset}/details': {
            get: {
                tags: ['Prices & market'],
                summary: 'Get market details for asset',
                description: 'Detailed market data for a single asset.',
                parameters: [{ name: 'asset', in: 'path', required: true, schema: { type: 'string', example: 'XLM' } }],
                responses: {
                    '200': { description: 'Market details', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/market/{asset}/chart': {
            get: {
                tags: ['Prices & market'],
                summary: 'Get price chart',
                description: 'Historical price data for charting.',
                parameters: [
                    { name: 'asset', in: 'path', required: true, schema: { type: 'string', example: 'XLM' } },
                    { name: 'days', in: 'query', schema: { type: 'integer', default: 7 } },
                ],
                responses: {
                    '200': {
                        description: 'Chart data',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                asset: { type: 'string' },
                                                data: { type: 'array', items: { type: 'object', properties: { timestamp: { type: 'number' }, price: { type: 'number' } } } },
                                                timeframe: { type: 'string' },
                                                dataPoints: { type: 'integer' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/status': {
            get: {
                tags: ['Auto-rebalancer'],
                summary: 'Get auto-rebalancer status',
                description: 'Current status and statistics of the automatic rebalancing service.',
                responses: {
                    '200': {
                        description: 'Status and statistics',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                status: { type: 'object', properties: { isRunning: { type: 'boolean' } } },
                                                statistics: { type: 'object' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/start': {
            post: {
                tags: ['Auto-rebalancer'],
                summary: 'Start auto-rebalancer',
                description: 'Start the automatic rebalancing service. Admin only.',
                security: [{ adminAuth: [] }],
                responses: {
                    '200': { description: 'Started', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/stop': {
            post: {
                tags: ['Auto-rebalancer'],
                summary: 'Stop auto-rebalancer',
                description: 'Stop the automatic rebalancing service. Admin only.',
                security: [{ adminAuth: [] }],
                responses: {
                    '200': { description: 'Stopped', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/force-check': {
            post: {
                tags: ['Auto-rebalancer'],
                summary: 'Force check',
                description: 'Trigger an immediate check of all portfolios. Admin only.',
                security: [{ adminAuth: [] }],
                responses: {
                    '200': { description: 'Check completed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/dry-run/{portfolioId}': {
            post: {
                tags: ['Auto-rebalancer'],
                summary: 'Dry-run a portfolio rebalance',
                description: 'Preview auto-rebalancer execution for one portfolio without submitting trades or writing history. Admin only.',
                parameters: [{ name: 'portfolioId', in: 'path', required: true, schema: { type: 'string' } }],
                security: [{ adminAuth: [] }],
                requestBody: {
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    options: {
                                        type: 'object',
                                        properties: {
                                            slippageOverrides: { type: 'object', additionalProperties: { type: 'number' } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                responses: {
                    '200': { description: 'Dry-run result', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '404': { description: 'Portfolio not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/auto-rebalancer/history': {
            get: {
                tags: ['Auto-rebalancer'],
                summary: 'Get auto-rebalance history',
                description: 'Recent automatic rebalance events. Admin only.',
                parameters: [
                    { name: 'portfolioId', in: 'query', schema: { type: 'string' } },
                    { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } },
                ],
                security: [{ adminAuth: [] }],
                responses: {
                    '200': { description: 'History list', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '401': { description: 'Unauthorized' },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/status': {
            get: {
                tags: ['System'],
                summary: 'Public connectivity status',
                description: 'Unauthenticated, cache-friendly status report for the Reflector oracle and the Stellar DEX, built from live probes (oracle reachability plus Horizon strict-send route finding). Always answers 200; the body carries the health. Use /api/health for a machine liveness gate.',
                responses: {
                    '200': {
                        description: 'Public connectivity report',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] },
                                                timestamp: { type: 'string', format: 'date-time' },
                                                checks: {
                                                    type: 'object',
                                                    properties: {
                                                        reflector_oracle: { $ref: '#/components/schemas/PublicStatusCheck' },
                                                        stellar_dex: { $ref: '#/components/schemas/PublicStatusCheck' },
                                                    },
                                                },
                                                cache: {
                                                    type: 'object',
                                                    properties: {
                                                        cached: { type: 'boolean' },
                                                        age_ms: { type: 'integer' },
                                                        ttl_ms: { type: 'integer' },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/system/status': {
            get: {
                tags: ['System'],
                summary: 'System status',
                description: 'Comprehensive system status: portfolios, rebalance history, risk, auto-rebalancer, indexer, feature flags.',
                responses: {
                    '200': {
                        description: 'System status',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                system: { type: 'object' },
                                                portfolios: { type: 'object' },
                                                rebalanceHistory: { type: 'object' },
                                                riskManagement: { type: 'object' },
                                                autoRebalancer: { type: 'object' },
                                                onChainIndexer: { type: 'object' },
                                                services: { type: 'object' },
                                                featureFlags: { type: 'object' },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/notifications/subscribe': {
            post: {
                tags: ['Notifications'],
                summary: 'Subscribe to notifications',
                description: 'Save notification preferences (email, webhook, events).',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: { $ref: '#/components/schemas/NotificationPreferencesInput' },
                            example: {
                                userId: 'user-123',
                                emailEnabled: true,
                                emailAddress: 'user@example.com',
                                webhookEnabled: false,
                                webhookUrl: null,
                                events: { rebalance: true, circuitBreaker: true, priceMovement: false, riskChange: true },
                            },
                        },
                    },
                },
                responses: {
                    '200': { description: 'Preferences saved', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/notifications/preferences': {
            get: {
                tags: ['Notifications'],
                summary: 'Get notification preferences',
                description: 'Get saved preferences for a user.',
                parameters: [{ name: 'userId', in: 'query', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { description: 'Preferences or null', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'userId required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { QueryValidationError: { $ref: '#/components/examples/QueryValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/notifications/unsubscribe': {
            delete: {
                tags: ['Notifications'],
                summary: 'Unsubscribe',
                description: 'Remove all notification preferences for a user.',
                parameters: [{ name: 'userId', in: 'query', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { description: 'Unsubscribed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'userId required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { QueryValidationError: { $ref: '#/components/examples/QueryValidationError' } } } } },
                    '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/notifications/alerts/thresholds': {
            get: {
                tags: ['Notifications'],
                summary: 'Get price alert thresholds',
                description: 'Get per-asset price alert threshold overrides and the global default threshold for a user.',
                parameters: [{ name: 'userId', in: 'query', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { description: 'Alert thresholds', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'userId required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { QueryValidationError: { $ref: '#/components/examples/QueryValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            put: {
                tags: ['Notifications'],
                summary: 'Set price alert thresholds',
                description: 'Set or merge per-asset price alert threshold overrides for a user.',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                required: ['thresholds'],
                                properties: {
                                    userId: { type: 'string', description: 'Required when auth is disabled' },
                                    thresholds: {
                                        type: 'object',
                                        additionalProperties: { type: 'number', minimum: 1 },
                                        description: 'Map of asset code to threshold percentage',
                                        example: { XLM: 7, BTC: 3 },
                                    },
                                },
                            },
                        },
                    },
                },
                responses: {
                    '200': { description: 'Updated alert thresholds', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { ValidationError: { $ref: '#/components/examples/ValidationError' } } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            delete: {
                tags: ['Notifications'],
                summary: 'Delete price alert threshold',
                description: 'Remove a single per-asset price alert threshold override for a user.',
                parameters: [
                    { name: 'userId', in: 'query', required: true, schema: { type: 'string' } },
                    { name: 'asset', in: 'query', required: true, schema: { type: 'string' }, description: 'Asset code (e.g. XLM)' },
                ],
                responses: {
                    '200': { description: 'Threshold removed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiEnvelope' } } } },
                    '400': { description: 'userId or asset required', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' }, examples: { QueryValidationError: { $ref: '#/components/examples/QueryValidationError' } } } } },
                    '404': { description: 'No override found for asset', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/queue/health': {
            get: {
                tags: ['Queue'],
                summary: 'Queue health',
                description: 'BullMQ queue depths and Redis connectivity.',
                responses: {
                    '200': {
                        description: 'Queue metrics (when Redis connected)',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean' },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                redisConnected: { type: 'boolean' },
                                                queues: {
                                                    type: 'object',
                                                    properties: {
                                                        portfolioCheck: { type: 'object' },
                                                        rebalance: { type: 'object' },
                                                        analyticsSnapshot: { type: 'object' },
                                                    },
                                                },
                                                workers: {
                                                    type: 'object',
                                                    description: 'Per-worker runtime status including lifecycle state, last-run timestamps, and scheduler registration',
                                                    properties: {
                                                        portfolioCheck: { type: 'object' },
                                                        rebalance: { type: 'object' },
                                                        analyticsSnapshot: { type: 'object' },
                                                    },
                                                },
                                            },
                                        },
                                        error: { type: 'object', nullable: true },
                                        timestamp: { type: 'string', format: 'date-time' },
                                    },
                                },
                            },
                        },
                    },
                    '503': { description: 'Redis unavailable', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/v1/backtest': {
            post: {
                tags: ['Portfolio'],
                summary: 'Run historical portfolio rebalance simulation',
                description: 'Simulates portfolio performance against buy-and-hold across a historical daily price window with leap day boundary handling, documenting included days and absent-day reasons.',
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: { $ref: '#/components/schemas/BacktestRequest' },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'Backtest simulation results with boundary and leap day documentation',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: { $ref: '#/components/schemas/BacktestResult' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '409': { description: 'Concurrency conflict — backtest already in progress for this portfolio', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '422': { description: 'Unprocessable entity / schema validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '503': { description: 'Historical price data unavailable from provider', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal simulation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
            get: {
                tags: ['Portfolio'],
                summary: 'List historical backtest simulation records',
                description: 'Retrieves historical backtest records with state consistency information, filtering by portfolio or status.',
                parameters: [
                    { name: 'portfolioId', in: 'query', schema: { type: 'string' }, description: 'Filter records by portfolio ID' },
                    { name: 'status', in: 'query', schema: { type: 'string', enum: ['completed', 'failed', 'running'] }, description: 'Filter by backtest status' },
                    { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Maximum records to return' },
                    { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Pagination offset' },
                ],
                responses: {
                    '200': {
                        description: 'List of persisted backtest records',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: {
                                            type: 'object',
                                            properties: {
                                                records: { type: 'array', items: { $ref: '#/components/schemas/BacktestRecord' } },
                                                count: { type: 'integer' },
                                                limit: { type: 'integer' },
                                                offset: { type: 'integer' },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        '/api/v1/backtest/{id}': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get backtest price window record by ID',
                description: 'Retrieves the persisted backtest record to verify state consistency with simulation results or failure states.',
                parameters: [
                    { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Backtest record ID' },
                ],
                responses: {
                    '200': {
                        description: 'Persisted backtest record',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: { $ref: '#/components/schemas/BacktestRecord' },
                                    },
                                },
                            },
                        },
                    },
                    '404': { description: 'Backtest record not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/backtest': {
            post: {
                tags: ['Portfolio'],
                summary: 'Run historical portfolio rebalance simulation (legacy path)',
                description: 'Legacy path for historical portfolio rebalancing simulation.',
                deprecated: true,
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: { $ref: '#/components/schemas/BacktestRequest' },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'Backtest simulation results',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: { $ref: '#/components/schemas/BacktestResult' },
                                    },
                                },
                            },
                        },
                    },
                    '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '409': { description: 'Concurrency conflict', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '503': { description: 'Historical price data unavailable from provider', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                    '500': { description: 'Internal error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
        '/api/backtest/{id}': {
            get: {
                tags: ['Portfolio'],
                summary: 'Get backtest price window record by ID (legacy path)',
                deprecated: true,
                parameters: [
                    { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
                ],
                responses: {
                    '200': {
                        description: 'Persisted backtest record',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        success: { type: 'boolean', example: true },
                                        data: { $ref: '#/components/schemas/BacktestRecord' },
                                    },
                                },
                            },
                        },
                    },
                    '404': { description: 'Backtest record not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
                },
            },
        },
    },
    components: {
        securitySchemes: {
            adminAuth: {
                type: 'apiKey',
                in: 'header',
                name: 'Authorization',
                description: 'Admin API key or bearer token',
            },
        },
        examples: {
            ValidationError: {
                summary: 'Validation error',
                value: {
                    success: false,
                    data: null,
                    error: {
                        code: 'VALIDATION_ERROR',
                        message: 'Invalid request payload',
                        details: [
                            { field: 'allocations', message: 'Allocations must sum to 100%' },
                        ],
                    },
                    timestamp: '2025-01-01T00:00:00.000Z',
                },
            },
            QueryValidationError: {
                summary: 'Query parameter validation error',
                value: {
                    success: false,
                    data: null,
                    error: {
                        code: 'VALIDATION_ERROR',
                        message: 'Invalid query parameters',
                        details: [
                            { field: 'limit', message: 'Number must be less than or equal to 500' },
                        ],
                    },
                    timestamp: '2025-01-01T00:00:00.000Z',
                },
            },
        },
        schemas: {
            ApiEnvelope: {
                type: 'object',
                properties: {
                    success: { type: 'boolean', example: true },
                    data: { nullable: true },
                    error: { nullable: true, $ref: '#/components/schemas/ApiErrorBody' },
                    timestamp: { type: 'string', format: 'date-time' },
                    meta: { type: 'object', additionalProperties: true },
                },
            },
            ApiErrorBody: {
                type: 'object',
                required: ['code', 'message'],
                properties: {
                    code: { type: 'string', example: 'VALIDATION_ERROR' },
                    message: { type: 'string', example: 'Invalid request payload' },
                    details: {
                        nullable: true,
                        oneOf: [
                            {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        field: { type: 'string' },
                                        message: { type: 'string' },
                                    },
                                },
                            },
                            { type: 'object' },
                        ],
                    },
                },
            },
            ApiError: {
                type: 'object',
                properties: {
                    success: { type: 'boolean', example: false },
                    data: { nullable: true, example: null },
                    error: { $ref: '#/components/schemas/ApiErrorBody' },
                    timestamp: { type: 'string', format: 'date-time' },
                },
            },
            BulkImportRowError: {
                type: 'object',
                required: ['row', 'field', 'message'],
                properties: {
                    row: { type: 'integer', example: 52 },
                    field: { type: 'string', example: 'asset' },
                    message: { type: 'string', example: 'Asset is required' },
                },
            },
            BulkImportValidationError: {
                type: 'object',
                required: ['error', 'code', 'message', 'correlationId', 'errors', 'meta'],
                properties: {
                    error: { type: 'string', example: 'VALIDATION_ERROR' },
                    code: { type: 'string', example: 'VALIDATION_ERROR' },
                    message: { type: 'string', example: 'Bulk import validation failed' },
                    correlationId: { type: 'string', example: 'corr-redacted' },
                    errors: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/BulkImportRowError' },
                    },
                    meta: {
                        type: 'object',
                        required: ['totalRows', 'validRows'],
                        properties: {
                            totalRows: { type: 'integer', example: 120 },
                            validRows: { type: 'integer', example: 119 },
                            truncatedErrors: { type: 'integer', example: 20 },
                        },
                    },
                },
            },
            PublicStatusCheck: {
                type: 'object',
                required: ['status', 'last_checked', 'latency_ms', 'reason', 'message'],
                properties: {
                    status: { type: 'string', enum: ['ok', 'degraded', 'down'], example: 'ok' },
                    last_checked: { type: 'string', format: 'date-time' },
                    latency_ms: { type: 'integer', example: 84 },
                    reason: {
                        type: 'string',
                        example: 'ok',
                        description: 'Probe-specific reason code, e.g. oracle: ok/not_configured/unreachable/timeout/http_error/no_data/stale; DEX: ok/no_path/timeout/http_error/api_unavailable/unsupported_asset/error.',
                    },
                    message: { type: 'string', example: 'Reflector oracle is reachable and serving fresh quotes.' },
                    details: { type: 'object', additionalProperties: true },
                },
            },
            Portfolio: { type: 'object' },
            PortfolioSummary: {
                type: 'object',
                required: ['id', 'name', 'total_value_usd', 'drift_status', 'last_rebalanced'],
                properties: {
                    id: { type: 'string', example: 'portfolio-abc123' },
                    name: { type: 'string', nullable: true, description: 'Null when the portfolio was never named.', example: 'Core holdings' },
                    total_value_usd: { type: 'number', description: 'Current USD value of all holdings. An asset with no available price contributes zero.', example: 10000 },
                    drift_status: {
                        type: 'string',
                        enum: ['ok', 'warning', 'critical'],
                        description: 'Largest allocation drift measured against the portfolio\'s own rebalance threshold: critical past the threshold, warning from half the threshold up to it, otherwise ok.',
                        example: 'warning',
                    },
                    last_rebalanced: { type: 'string', format: 'date-time', nullable: true, example: '2026-01-02T00:00:00.000Z' },
                },
            },
            PriceData: { type: 'object' },
            RiskMetrics: { type: 'object' },
            RebalanceResult: { type: 'object' },
            NotificationEventsInput: {
                type: 'object',
                required: ['rebalance', 'circuitBreaker', 'priceMovement', 'riskChange'],
                properties: {
                    rebalance: { type: 'boolean' },
                    circuitBreaker: { type: 'boolean' },
                    priceMovement: { type: 'boolean' },
                    riskChange: { type: 'boolean' },
                },
            },
            NotificationPreferencesInput: {
                type: 'object',
                required: ['emailEnabled', 'webhookEnabled', 'events'],
                properties: {
                    userId: { type: 'string', description: 'Omitted when JWT auth is enabled (derived from token).' },
                    emailEnabled: { type: 'boolean' },
                    emailAddress: { type: 'string', format: 'email', description: 'Required when emailEnabled is true.' },
                    webhookEnabled: { type: 'boolean' },
                    webhookUrl: { type: 'string', format: 'uri', pattern: '^https?://', description: 'Required when webhookEnabled is true. Must use http or https.' },
                    events: { $ref: '#/components/schemas/NotificationEventsInput' },
                    digestMode: { type: 'string', enum: ['immediate','daily','weekly'], description: 'Delivery mode for notifications: immediate (per-event), daily digest, or weekly digest.' },
                    priceAlertThresholds: { type: 'object', additionalProperties: { type: 'number', minimum: 1 }, description: 'Per-asset price alert threshold overrides keyed by asset code (e.g. XLM).', example: { XLM: 7, BTC: 3 } },
                },
            },
            BacktestRequest: {
                type: 'object',
                properties: {
                    portfolioId: {
                        type: 'string',
                        description: 'Optional portfolio ID to evaluate using its saved allocations and threshold.',
                        example: 'port-12345',
                    },
                    allocations: {
                        type: 'object',
                        additionalProperties: { type: 'number' },
                        description: 'Target allocation weights summing to 100%. Required when portfolioId is not provided.',
                        example: { XLM: 50, USDC: 50 },
                    },
                    threshold: {
                        type: 'number',
                        minimum: 1,
                        maximum: 50,
                        description: 'Rebalance drift trigger threshold in percentage points (1-50). Required when portfolioId is not provided.',
                        example: 5,
                    },
                    days: {
                        type: 'integer',
                        minimum: 7,
                        maximum: 365,
                        default: 90,
                        description: 'Historical lookback period in days (7-365).',
                    },
                    initialValue: {
                        type: 'number',
                        default: 10000,
                        description: 'Starting portfolio value in USD.',
                    },
                    from: {
                        type: 'string',
                        format: 'date-time',
                        description: 'Optional start ISO date-time of the historical window.',
                    },
                    to: {
                        type: 'string',
                        format: 'date-time',
                        description: 'Optional end ISO date-time of the historical window.',
                    },
                },
            },
            BacktestResult: {
                type: 'object',
                properties: {
                    id: { type: 'string', example: 'bt_5dc8ced3-d819-43ac-a3ed-e858ade7db59' },
                    status: { type: 'string', enum: ['completed', 'failed', 'running'], example: 'completed' },
                    hasLeapDay: { type: 'boolean', example: true },
                    leapDayIncluded: { type: 'boolean', example: true },
                    threshold: { type: 'number', example: 5 },
                    allocations: { type: 'object', example: { XLM: 50, USDC: 50 } },
                    startTimestamp: { type: 'integer', example: 1709078400 },
                    endTimestamp: { type: 'integer', example: 1709251200 },
                    startDate: { type: 'string', example: '2024-02-28' },
                    endDate: { type: 'string', example: '2024-03-01' },
                    days: { type: 'integer', example: 3 },
                    initialValue: { type: 'number', example: 10000 },
                    finalValue: { type: 'number', example: 10520.45 },
                    totalReturnPct: { type: 'number', example: 5.2 },
                    buyAndHoldFinalValue: { type: 'number', example: 10210.10 },
                    buyAndHoldReturnPct: { type: 'number', example: 2.1 },
                    rebalanceCount: { type: 'integer', example: 1 },
                    maxDrawdownPct: { type: 'number', example: 3.4 },
                    maxDriftObservedPct: { type: 'number', example: 8.5 },
                    events: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                timestamp: { type: 'integer' },
                                date: { type: 'string' },
                                maxDriftPct: { type: 'number' },
                                asset: { type: 'string' },
                                portfolioValue: { type: 'number' },
                            },
                        },
                    },
                    timeline: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                timestamp: { type: 'integer' },
                                date: { type: 'string' },
                                value: { type: 'number' },
                                buyAndHoldValue: { type: 'number' },
                                maxDriftPct: { type: 'number' },
                                rebalanced: { type: 'boolean' },
                            },
                        },
                    },
                    includedDays: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'List of UTC dates (YYYY-MM-DD) with complete asset quotes included in the backtest simulation.',
                        example: ['2024-02-28', '2024-02-29', '2024-03-01'],
                    },
                    absentDayReasons: {
                        type: 'object',
                        additionalProperties: { type: 'string' },
                        description: 'Map of absent UTC calendar dates to explicit reason for omission (e.g. leap day quotes unavailable, incomplete asset coverage).',
                        example: { '2024-02-29': 'Leap day price feed unavailable for asset(s): BTC' },
                    },
                    absentDays: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                date: { type: 'string' },
                                timestamp: { type: 'integer' },
                                isLeapDay: { type: 'boolean' },
                                missingAssets: { type: 'array', items: { type: 'string' } },
                                reason: { type: 'string' },
                            },
                        },
                    },
                    decision: {
                        type: 'object',
                        properties: {
                            status: { type: 'string', example: 'completed' },
                            totalWindowDays: { type: 'integer', example: 3 },
                            includedDaysCount: { type: 'integer', example: 3 },
                            absentDaysCount: { type: 'integer', example: 0 },
                            hasLeapDay: { type: 'boolean', example: true },
                            leapDayIncluded: { type: 'boolean', example: true },
                            includedDays: { type: 'array', items: { type: 'string' } },
                            absentDayReasons: { type: 'object', additionalProperties: { type: 'string' } },
                            evaluationSummary: { type: 'string', example: 'Evaluated 3 of 3 window days; leap day (Feb 29) successfully included.' },
                        },
                    },
                    simulated: { type: 'boolean', example: true },
                    dataSource: { type: 'string', example: 'coingecko_market_chart' },
                    disclaimer: { type: 'string' },
                },
            },
            UpdateAllocationsRequest: {
                type: 'object',
                required: ['allocations'],
                properties: {
                    allocations: {
                        type: 'object',
                        additionalProperties: { type: 'number' },
                        description: 'Target asset weights summing to exactly 100%, between 1 and 10 assets.',
                        example: { XLM: 60, USDC: 40 },
                    },
                    version: {
                        type: 'integer',
                        description: 'Optional expected version for compare-and-set concurrency guard.',
                        example: 1,
                    },
                },
            },
            AllocationEditDecision: {
                type: 'object',
                required: ['result', 'applied', 'committedVersion', 'executionState', 'reason'],
                properties: {
                    result: {
                        type: 'string',
                        enum: ['committed', 'conflict_rebalancing', 'conflict_version', 'not_found', 'validation_error'],
                        description: 'Stable result code documenting the persistence boundary outcome.',
                        example: 'committed',
                    },
                    applied: {
                        type: 'boolean',
                        description: 'Whether the allocation edit was committed to storage.',
                        example: true,
                    },
                    committedVersion: {
                        type: 'integer',
                        description: 'The committed version number of the portfolio record.',
                        example: 2,
                    },
                    executionState: {
                        type: 'string',
                        enum: ['idle', 'rebalancing', 'completed', 'failed'],
                        description: 'Current execution state of the rebalancing workflow.',
                        example: 'idle',
                    },
                    reason: {
                        type: 'string',
                        description: 'Human-readable explanation of the boundary decision.',
                        example: 'Allocation edit successfully committed',
                    },
                    portfolio: {
                        $ref: '#/components/schemas/Portfolio',
                    },
                },
            },
            BacktestRecord: {
                type: 'object',
                description: 'Persisted backtest price window execution record guaranteeing state consistency.',
                properties: {
                    id: { type: 'string', example: 'bt_5dc8ced3-d819-43ac-a3ed-e858ade7db59' },
                    portfolioId: { type: 'string', example: 'port-12345' },
                    allocations: { type: 'object', example: { XLM: 50, USDC: 50 } },
                    threshold: { type: 'number', example: 5 },
                    initialValue: { type: 'number', example: 10000 },
                    days: { type: 'integer', example: 30 },
                    from: { type: 'string', format: 'date-time' },
                    to: { type: 'string', format: 'date-time' },
                    startDate: { type: 'string', example: '2024-02-28' },
                    endDate: { type: 'string', example: '2024-03-01' },
                    startTimestamp: { type: 'integer', example: 1709078400 },
                    endTimestamp: { type: 'integer', example: 1709251200 },
                    status: { type: 'string', enum: ['completed', 'failed', 'running'], example: 'completed' },
                    hasLeapDay: { type: 'boolean', example: true },
                    leapDayIncluded: { type: 'boolean', example: true },
                    includedDays: { type: 'array', items: { type: 'string' } },
                    absentDayReasons: { type: 'object', additionalProperties: { type: 'string' } },
                    absentDays: { type: 'array', items: { type: 'object' } },
                    decision: { type: 'object' },
                    events: { type: 'array', items: { type: 'object' } },
                    result: {
                        type: 'object',
                        properties: {
                            days: { type: 'integer' },
                            initialValue: { type: 'number' },
                            finalValue: { type: 'number' },
                            totalReturnPct: { type: 'number' },
                            buyAndHoldFinalValue: { type: 'number' },
                            buyAndHoldReturnPct: { type: 'number' },
                            rebalanceCount: { type: 'integer' },
                            maxDrawdownPct: { type: 'number' },
                            maxDriftObservedPct: { type: 'number' },
                        },
                    },
                    error: { type: 'string', nullable: true },
                    createdAt: { type: 'string', format: 'date-time' },
                    updatedAt: { type: 'string', format: 'date-time' },
                },
            },
        },
    },
};

export default spec;