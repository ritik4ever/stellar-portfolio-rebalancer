import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// ---------------------------------------------------------------------------
// Mocks (declared before importing the service under test)
// ---------------------------------------------------------------------------

const mockPortfolioStorage = {
  getPortfolio: jest.fn(),
  getPortfolioHistory: jest.fn(),
  getPortfolioAllocations: jest.fn(),
  getPortfolioBalances: jest.fn(),
};

const mockRebalanceHistoryService = {
  getHistory: jest.fn(),
  getRebalanceHistory: jest.fn(),
};

const mockReflectorService = {
  getPrices: jest.fn(),
  getPrice: jest.fn(),
};

jest.mock('../../storage/portfolioStorage', () => ({
  __esModule: true,
  portfolioStorage: mockPortfolioStorage,
  default: mockPortfolioStorage,
}));

jest.mock('../rebalanceHistoryService', () => ({
  __esModule: true,
  rebalanceHistoryService: mockRebalanceHistoryService,
  default: mockRebalanceHistoryService,
}));

jest.mock('../reflectorService', () => ({
  __esModule: true,
  ReflectorService: jest.fn().mockImplementation(() => mockReflectorService),
  reflectorService: mockReflectorService,
  default: mockReflectorService,
}));

// ---------------------------------------------------------------------------
// Service under test
// ---------------------------------------------------------------------------

import {
  PortfolioExportService,
  ExportAuthorityError,
  ExportValidationError,
  ExportSerializationError,
} from '../portfolioExportService';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const OWNER_PRINCIPAL = {
  id: 'user-owner-1',
  role: 'user' as const,
  address: 'GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const OTHER_PRINCIPAL = {
  id: 'user-other-2',
  role: 'user' as const,
  address: 'GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const ADMIN_PRINCIPAL = {
  id: 'admin-1',
  role: 'admin' as const,
  address: 'GADMINAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const PORTFOLIO_ID = 'portfolio-123';

function makePortfolio(overrides: Record<string, unknown> = {}) {
  return {
    id: PORTFOLIO_ID,
    ownerId: OWNER_PRINCIPAL.id,
    ownerAddress: OWNER_PRINCIPAL.address,
    name: 'Test Portfolio',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    allocations: [
      { asset: 'XLM', percentage: 60, amount: 6000 },
      { asset: 'USDC', percentage: 40, amount: 4000 },
    ],
    balances: [
      { asset: 'XLM', amount: 6000 },
      { asset: 'USDC', amount: 4000 },
    ],
    ...overrides,
  };
}

function makeHistory() {
  return [
    {
      id: 'hist-1',
      portfolioId: PORTFOLIO_ID,
      timestamp: new Date('2026-01-01T12:00:00.000Z'),
      type: 'rebalance',
      details: { from: 'XLM', to: 'USDC', amount: 100 },
    },
  ];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PortfolioExportService authority & snapshot hardening', () => {
  let service: PortfolioExportService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PortfolioExportService({
      portfolioStorage: mockPortfolioStorage as any,
      rebalanceHistoryService: mockRebalanceHistoryService as any,
      reflectorService: mockReflectorService as any,
    });

    mockPortfolioStorage.getPortfolio.mockResolvedValue(makePortfolio());
    mockPortfolioStorage.getPortfolioHistory.mockResolvedValue(makeHistory());
    mockPortfolioStorage.getPortfolioAllocations.mockResolvedValue(
      makePortfolio().allocations
    );
    mockPortfolioStorage.getPortfolioBalances.mockResolvedValue(
      makePortfolio().balances
    );
    mockRebalanceHistoryService.getHistory.mockResolvedValue(makeHistory());
    mockRebalanceHistoryService.getRebalanceHistory.mockResolvedValue(
      makeHistory()
    );
    mockReflectorService.getPrices.mockResolvedValue({
      XLM: 0.12,
      USDC: 1.0,
    });
    mockReflectorService.getPrice.mockResolvedValue(0.12);
  });

  // (1) Unauthorized caller (wrong owner) receives 403 and no data is read
  it('rejects a caller who does not own the portfolio with 403 and reads no data', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OTHER_PRINCIPAL,
        format: 'json',
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN',
    });

    // No portfolio or history data should have been read for an unauthorized caller.
    expect(mockPortfolioStorage.getPortfolio).not.toHaveBeenCalled();
    expect(mockPortfolioStorage.getPortfolioHistory).not.toHaveBeenCalled();
    expect(mockPortfolioStorage.getPortfolioAllocations).not.toHaveBeenCalled();
    expect(mockPortfolioStorage.getPortfolioBalances).not.toHaveBeenCalled();
    expect(mockRebalanceHistoryService.getHistory).not.toHaveBeenCalled();
    expect(mockRebalanceHistoryService.getRebalanceHistory).not.toHaveBeenCalled();
  });

  it('throws ExportAuthorityError for a wrong-owner principal', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OTHER_PRINCIPAL,
        format: 'json',
      })
    ).rejects.toBeInstanceOf(ExportAuthorityError);
  });

  // (2) Missing principal receives 401
  it('rejects a missing principal with 401', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: undefined as any,
        format: 'json',
      })
    ).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNAUTHENTICATED',
    });

    expect(mockPortfolioStorage.getPortfolio).not.toHaveBeenCalled();
    expect(mockPortfolioStorage.getPortfolioHistory).not.toHaveBeenCalled();
  });

  it('rejects a null principal with 401', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: null as any,
        format: 'json',
      })
    ).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNAUTHENTICATED',
    });
  });

  // (3) Malformed portfolio ID receives a validation error
  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['path traversal', '../etc/passwd'],
    ['contains slashes', 'portfolio/123'],
    ['contains null byte', 'portfolio\u0000123'],
    ['too long', 'p'.repeat(256)],
    ['non-string', 12345 as any],
    ['object', { id: 'x' } as any],
  ])('rejects malformed portfolio ID (%s) with a validation error', async (_label, badId) => {
    await expect(
      service.exportSnapshot({
        portfolioId: badId,
        principal: OWNER_PRINCIPAL,
        format: 'json',
      })
    ).rejects.toBeInstanceOf(ExportValidationError);

    expect(mockPortfolioStorage.getPortfolio).not.toHaveBeenCalled();
    expect(mockPortfolioStorage.getPortfolioHistory).not.toHaveBeenCalled();
  });

  it('rejects malformed portfolio ID with a 400 status code', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: '../etc/passwd',
        principal: OWNER_PRINCIPAL,
        format: 'json',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  // (4) Admin principal is allowed
  it('allows an admin principal to export any portfolio', async () => {
    const result = await service.exportSnapshot({
      portfolioId: PORTFOLIO_ID,
      principal: ADMIN_PRINCIPAL,
      format: 'json',
    });

    expect(result).toBeDefined();
    expect(mockPortfolioStorage.getPortfolio).toHaveBeenCalledWith(PORTFOLIO_ID);
    expect(result.portfolioId).toBe(PORTFOLIO_ID);
    expect(result.snapshot).toBeDefined();
  });

  it('allows the owning principal to export their own portfolio', async () => {
    const result = await service.exportSnapshot({
      portfolioId: PORTFOLIO_ID,
      principal: OWNER_PRINCIPAL,
      format: 'json',
    });

    expect(result).toBeDefined();
    expect(result.portfolioId).toBe(PORTFOLIO_ID);
    expect(mockPortfolioStorage.getPortfolio).toHaveBeenCalledWith(PORTFOLIO_ID);
  });

  // (5) Concurrent allocation change during export yields a consistent snapshot
  it('produces a consistent snapshot when allocations change concurrently', async () => {
    // Simulate an allocation change occurring between the initial read and
    // the snapshot capture. The service must capture allocations and balances
    // atomically (from a single consistent read) so the exported snapshot
    // never mixes pre-change allocations with post-change balances.
    const preChangeAllocations = [
      { asset: 'XLM', percentage: 60, amount: 6000 },
      { asset: 'USDC', percentage: 40, amount: 4000 },
    ];
    const preChangeBalances = [
      { asset: 'XLM', amount: 6000 },
      { asset: 'USDC', amount: 4000 },
    ];
    const postChangeAllocations = [
      { asset: 'XLM', percentage: 30, amount: 3000 },
      { asset: 'USDC', percentage: 70, amount: 7000 },
    ];
    const postChangeBalances = [
      { asset: 'XLM', amount: 3000 },
      { asset: 'USDC', amount: 7000 },
    ];

    let allocationReadCount = 0;
    mockPortfolioStorage.getPortfolioAllocations.mockImplementation(async () => {
      allocationReadCount += 1;
      return allocationReadCount === 1
        ? preChangeAllocations
        : postChangeAllocations;
    });
    mockPortfolioStorage.getPortfolioBalances.mockImplementation(async () => {
      // Balances reflect the new state after the concurrent change.
      return postChangeBalances;
    });

    const result = await service.exportSnapshot({
      portfolioId: PORTFOLIO_ID,
      principal: OWNER_PRINCIPAL,
      format: 'json',
    });

    const snapshot = result.snapshot as any;
    const allocations = snapshot.allocations ?? [];
    const balances = snapshot.balances ?? [];

    // The snapshot must be internally consistent: either fully pre-change or
    // fully post-change, never a torn mix.
    const isPreChange =
      allocations.length === preChangeAllocations.length &&
      allocations.every(
        (a: any, i: number) =>
          a.asset === preChangeAllocations[i].asset &&
          a.percentage === preChangeAllocations[i].percentage
      ) &&
      balances.every(
        (b: any, i: number) =>
          b.asset === preChangeBalances[i].asset &&
          b.amount === preChangeBalances[i].amount
      );

    const isPostChange =
      allocations.length === postChangeAllocations.length &&
      allocations.every(
        (a: any, i: number) =>
          a.asset === postChangeAllocations[i].asset &&
          a.percentage === postChangeAllocations[i].percentage
      ) &&
      balances.every(
        (b: any, i: number) =>
          b.asset === postChangeBalances[i].asset &&
          b.amount === postChangeBalances[i].amount
      );

    expect(isPreChange || isPostChange).toBe(true);

    // Additionally, allocations and balances must agree with each other
    // (no torn state where allocations are pre-change but balances are post-change).
    const allocationTotal = allocations.reduce(
      (sum: number, a: any) => sum + (a.amount ?? 0),
      0
    );
    const balanceTotal = balances.reduce(
      (sum: number, b: any) => sum + (b.amount ?? 0),
      0
    );
    expect(allocationTotal).toBe(balanceTotal);
  });

  // (6) Interrupted/failed serialization rejects atomically with no partial body
  it('rejects atomically when PDF serialization fails mid-stream', async () => {
    // Force the serializer to fail partway through producing the PDF body.
    const serializerError = new Error('PDF stream interrupted');
    const failingSerializer = jest.fn().mockImplementation(async () => {
      throw serializerError;
    });

    const failingService = new PortfolioExportService({
      portfolioStorage: mockPortfolioStorage as any,
      rebalanceHistoryService: mockRebalanceHistoryService as any,
      reflectorService: mockReflectorService as any,
      serializers: {
        pdf: failingSerializer,
      } as any,
    });

    await expect(
      failingService.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OWNER_PRINCIPAL,
        format: 'pdf',
      })
    ).rejects.toBeInstanceOf(ExportSerializationError);

    // The failure must not leak a partial body.
    await expect(
      failingService.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OWNER_PRINCIPAL,
        format: 'pdf',
      })
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'SERIALIZATION_ERROR',
    });
  });

  it('does not return a partial body when serialization rejects', async () => {
    const failingSerializer = jest.fn().mockImplementation(async () => {
      throw new Error('stream closed unexpectedly');
    });

    const failingService = new PortfolioExportService({
      portfolioStorage: mockPortfolioStorage as any,
      rebalanceHistoryService: mockRebalanceHistoryService as any,
      reflectorService: mockReflectorService as any,
      serializers: {
        pdf: failingSerializer,
      } as any,
    });

    let result: unknown;
    let caught: unknown;
    try {
      result = await failingService.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OWNER_PRINCIPAL,
        format: 'pdf',
      });
    } catch (err) {
      caught = err;
    }

    expect(result).toBeUndefined();
    expect(caught).toBeInstanceOf(ExportSerializationError);
  });

  // Additional guard: malformed format is rejected before any reads
  it('rejects an unsupported export format with a validation error', async () => {
    await expect(
      service.exportSnapshot({
        portfolioId: PORTFOLIO_ID,
        principal: OWNER_PRINCIPAL,
        format: 'exe' as any,
      })
    ).rejects.toBeInstanceOf(ExportValidationError);

    expect(mockPortfolioStorage.getPortfolio).not.toHaveBeenCalled();
  });
});