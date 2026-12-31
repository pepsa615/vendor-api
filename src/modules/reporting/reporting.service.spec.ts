import { describe, expect, it, vi } from 'vitest';
import { ReportingService } from './reporting.service.js';

describe('ReportingService', () => {
  it('calculates period-over-period dashboard growth from tenant-owned records', async () => {
    const dispatchFindMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          status: 'COMPLETED',
          dispatcherId: null,
          payoutAmountMinor: 200,
          optimizedDistanceMetres: 2000,
          createdAt: new Date('2026-02-10'),
          items: [{ order: { amountMinor: 1000, source: 'STAFF' } }],
        },
        {
          status: 'COMPLETED',
          dispatcherId: null,
          payoutAmountMinor: 200,
          optimizedDistanceMetres: 2000,
          createdAt: new Date('2026-02-15'),
          items: [{ order: { amountMinor: 1000, source: 'STAFF' } }],
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 'COMPLETED',
          payoutAmountMinor: 200,
          optimizedDistanceMetres: 2000,
          items: [{ order: { amountMinor: 1000 } }],
        },
      ]);
    const db = {
      dispatch: {
        findMany: dispatchFindMany,
        groupBy: vi.fn().mockResolvedValue([]),
      },
      vendorSettlementEntry: {
        aggregate: vi
          .fn()
          .mockResolvedValueOnce({ _sum: { earningsMinor: 500 } })
          .mockResolvedValueOnce({ _sum: { earningsMinor: 250 } }),
      },
      order: {
        aggregate: vi
          .fn()
          .mockResolvedValueOnce({
            _count: { _all: 3, distanceMetres: 2 },
            _sum: { amountMinor: 450_000, distanceMetres: 25_000 },
          })
          .mockResolvedValueOnce({
            _count: { _all: 1, distanceMetres: 0 },
            _sum: { amountMinor: 150_000, distanceMetres: null },
          })
          .mockResolvedValueOnce({
            _count: { _all: 1, distanceMetres: 1 },
            _sum: { amountMinor: 150_000, distanceMetres: 12_500 },
          })
          .mockResolvedValueOnce({
            _count: { _all: 2, distanceMetres: 1 },
            _sum: { amountMinor: 300_000, distanceMetres: 12_500 },
          }),
        findMany: vi.fn().mockResolvedValue([]),
        groupBy: vi
          .fn()
          .mockResolvedValueOnce([
            {
              source: 'STAFF',
              status: 'ACCEPTED',
              _count: { _all: 2 },
              _sum: { amountMinor: 2000 },
            },
          ])
          .mockResolvedValueOnce([
            {
              source: 'STAFF',
              status: 'ACCEPTED',
              _count: { _all: 1 },
              _sum: { amountMinor: 1000 },
            },
          ]),
      },
      customer: { count: vi.fn().mockResolvedValue(0) },
      manifest: { count: vi.fn().mockResolvedValue(0) },
      dispatcher: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const result = await new ReportingService(db as never).dashboard(
      'tenant-a',
      {
        from: '2026-02-01',
        to: '2026-03-01',
        page: 1,
        pageSize: 20,
      },
    );
    expect(result.overview.dispatch.growth.all).toBe(100);
    expect(result.overview.revenue.growth.earningsMinor).toBe(100);
    expect(result.overview.order.growth.all).toBe(100);
    // Pepsa-sent parcels are a delivery report, never customer-order metrics.
    expect(result.overview.order.all).toBe(2);
    expect(result.overall.orders).toBe(2);
    expect(result.overview.deliveryReport).toMatchObject({
      parcels: 3,
      valueMinor: 450_000,
      distanceMetres: 25_000,
      settled: { parcels: 1, valueMinor: 150_000 },
      unsettled: { parcels: 2, valueMinor: 300_000 },
    });
    expect(result.overall.deliveryReportParcels).toBe(3);
    for (const [query] of (db.order.groupBy as any).mock.calls)
      expect(query.where.source).toEqual({ not: 'EXTERNAL_PARTNER' });
    for (const [query] of (db.order.aggregate as any).mock.calls)
      expect(query.where.source).toBe('EXTERNAL_PARTNER');
    expect(
      dispatchFindMany.mock.calls.every(
        ([query]) => query.where.tenantId === 'tenant-a',
      ),
    ).toBe(true);
  });

  it('rejects inverted and overlong reporting ranges', () => {
    const service = new ReportingService({} as never);
    expect(() =>
      service.range({
        from: '2026-02-01',
        to: '2026-01-01',
        page: 1,
        pageSize: 20,
      }),
    ).toThrow();
    expect(() =>
      service.range({
        from: '2024-01-01',
        to: '2026-01-01',
        page: 1,
        pageSize: 20,
      }),
    ).toThrow();
  });

  it('escapes formula cells in CSV exports', async () => {
    const db = {
      $transaction: vi.fn(async (queries: Promise<unknown>[]) =>
        Promise.all(queries),
      ),
      order: {
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 0, distanceMetres: 0 },
          _sum: { amountMinor: null, distanceMetres: null },
        }),
      },
      vendorSettlementEntry: {
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 1 },
          _sum: { totalAmountMinor: 100, earningsMinor: 100 },
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            sourceReference: '=HYPERLINK("bad")',
            source: 'CUSTOMER_LINK',
            counterpartyName: '+name',
            status: 'COMPLETED',
            totalAmountMinor: 100,
            earningsMinor: 100,
            currency: 'NGN',
            createdAt: new Date('2026-01-01'),
          },
        ]),
        count: vi.fn().mockResolvedValue(1),
      },
    };
    const service = new ReportingService(db as never);
    const csv = await service.settlementsCsv('tenant', {
      from: '2025-12-01',
      to: '2026-02-01',
      page: 1,
      pageSize: 20,
    });
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'+name");
  });
});

describe('ReportingService search presentation', () => {
  it('routes Pepsa-sent parcels to the delivery report, not customer orders', async () => {
    const db = {
      order: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'ext-1',
            publicReference: 'EXT-ABC',
            status: 'RECORDED',
            source: 'EXTERNAL_PARTNER',
            partnerName: 'GIG',
          },
          {
            id: 'o1',
            publicReference: 'ORD-1',
            status: 'ACCEPTED',
            source: 'CUSTOMER_LINK',
            partnerName: null,
          },
        ]),
      },
      dispatch: { findMany: vi.fn().mockResolvedValue([]) },
      manifest: { findMany: vi.fn().mockResolvedValue([]) },
      customer: { findMany: vi.fn().mockResolvedValue([]) },
      dispatcher: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const result = await new ReportingService(db as never).search(
      'tenant-a',
      ['*'],
      'EXT',
    );
    expect(result.orders[0]).toEqual({
      label: 'EXT-ABC',
      detail: 'Delivery report · sent by Pepsa via GIG',
      href: '/operations?view=delivery-report&search=EXT-ABC',
    });
    expect(result.orders[1].href).toBe(
      '/open-dispatch?view=customer-orders&search=ORD-1',
    );
  });
});

describe('ReportingService analytics dating (Prince points)', () => {
  it('settlements report filters by occurredAt and surfaces unsettled external value', async () => {
    const entryFindMany = vi.fn().mockResolvedValue([]);
    const db = {
      vendorSettlementEntry: {
        findMany: entryFindMany,
        count: vi.fn().mockResolvedValue(0),
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 0 },
          _sum: { totalAmountMinor: null, earningsMinor: null },
        }),
      },
      order: {
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 31, distanceMetres: 0 },
          _sum: { amountMinor: 1_705_000, distanceMetres: null },
        }),
      },
    };
    const result = await new ReportingService(db as never).settlements(
      'tenant',
      {
        from: '2026-09-01',
        to: '2026-10-01',
        page: 1,
        pageSize: 20,
      },
    );
    const where = entryFindMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([
      {
        occurredAt: { gte: new Date('2026-09-01'), lt: new Date('2026-10-01') },
      },
      {
        occurredAt: null,
        createdAt: { gte: new Date('2026-09-01'), lt: new Date('2026-10-01') },
      },
    ]);
    expect(result.unsettledExternal).toMatchObject({
      parcels: 31,
      valueMinor: 1_705_000,
    });
  });

  it('operations report carries external parcels separately from dispatches', async () => {
    const db = {
      dispatch: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      order: {
        aggregate: vi
          .fn()
          .mockResolvedValueOnce({
            _count: { _all: 2, distanceMetres: 2 },
            _sum: { amountMinor: 110_000, distanceMetres: 25_000 },
          })
          .mockResolvedValueOnce({
            _count: { _all: 0, distanceMetres: 0 },
            _sum: { amountMinor: null, distanceMetres: null },
          })
          .mockResolvedValueOnce({
            _count: { _all: 2, distanceMetres: 2 },
            _sum: { amountMinor: 110_000, distanceMetres: 25_000 },
          }),
      },
    };
    const result = await new ReportingService(db as never).operations(
      'tenant',
      {
        from: '2026-09-01',
        to: '2026-10-01',
        page: 1,
        pageSize: 20,
      },
    );
    expect(result.total).toBe(0);
    expect(result.externalParcels).toMatchObject({
      parcels: 2,
      valueMinor: 110_000,
      distanceMetres: 25_000,
      unsettled: { parcels: 2, valueMinor: 110_000 },
    });
  });
});
