import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service.js';

describe('OrdersService state policy', () => {
  const order = {
    id: 'order-1',
    tenantId: 'tenant-1',
    source: 'CUSTOMER_LINK',
    status: 'PENDING_ACCEPTANCE',
    paymentStatus: 'PAID',
  };
  it('accepts only a paid customer-link order awaiting acceptance', async () => {
    const db = {
      idempotencyRecord: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      },
      order: {
        findFirst: vi.fn().mockResolvedValue(order),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new OrdersService(
      db as never,
      {} as never,
      {} as never,
      {
        record: vi.fn(),
      } as never,
      {} as never,
      {} as never,
    );
    vi.spyOn(service, 'detail').mockResolvedValue(order as never);
    await expect(
      service.transition('tenant-1', 'actor-1', 'order-1', 'accept', 'key-1'),
    ).resolves.toEqual(order);
  });
  it('rejects acceptance before verified payment', async () => {
    const db = {
      idempotencyRecord: { findUnique: vi.fn().mockResolvedValue(null) },
      order: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ ...order, paymentStatus: 'PENDING' }),
      },
    };
    const service = new OrdersService(
      db as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      service.transition('tenant-1', 'actor-1', 'order-1', 'accept', 'key-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('OrdersService delivery-report presentation', () => {
  const external = {
    id: 'ext-1',
    tenantId: 'tenant-1',
    publicReference: 'EXT-ABC',
    source: 'EXTERNAL_PARTNER',
    status: 'RECORDED',
    paymentStatus: 'NOT_REQUIRED',
    partnerId: 'partner-gig',
    partnerName: 'GIG',
    externalReference: 'GIG-1',
    amountMinor: 150_000,
    currency: 'NGN',
    occurredAt: new Date('2026-12-28T08:15:00.000Z'),
    customerId: null,
    customer: null,
    sender: { name: 'GIG', partnerId: 'partner-gig' },
    receiver: { name: 'External partner delivery', partnerId: 'partner-gig' },
    dispatcher: {
      id: 'dispatcher-1',
      approvedRevision: { firstName: 'Ada', lastName: 'Rider' },
    },
    externalSettlementLine: null,
  };
  const makeService = (db: any) =>
    new OrdersService(
      db,
      {} as never,
      {} as never,
      { record: vi.fn() } as never,
      {} as never,
      {} as never,
    );
  const listDb = () => {
    const findMany = vi.fn().mockResolvedValue([external]);
    const count = vi.fn().mockResolvedValue(1);
    return {
      findMany,
      count,
      db: {
        $transaction: vi.fn(async (queries: Promise<unknown>[]) =>
          Promise.all(queries),
        ),
        order: { findMany, count },
      },
    };
  };

  it('excludes delivery-report records from the default order list', async () => {
    const { db, findMany, count } = listDb();
    await makeService(db).list('tenant-1', { page: 1, pageSize: 20 });
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: 'tenant-1',
      source: { not: 'EXTERNAL_PARTNER' },
    });
    expect(count.mock.calls[0][0].where.source).toEqual({
      not: 'EXTERNAL_PARTNER',
    });
  });

  it('fetches the delivery report only on explicit source/partner filter', async () => {
    for (const query of [
      { source: 'EXTERNAL_PARTNER' },
      { partnerId: 'partner-gig' },
    ]) {
      const { db, findMany } = listDb();
      const result = await makeService(db).list('tenant-1', {
        page: 1,
        pageSize: 20,
        ...query,
      });
      expect(findMany.mock.calls[0][0].where.source).not.toEqual({
        not: 'EXTERNAL_PARTNER',
      });
      expect(result.items[0]).toMatchObject({
        recordKind: 'DELIVERY_REPORT',
        isCustomerOrder: false,
        presentationStatus: 'DELIVERED',
        sentBy: 'Pepsa',
        partnerName: 'GIG',
        riderName: 'Ada Rider',
        settlementStatus: 'UNSETTLED',
        customer: null,
      });
    }
    const { db, findMany } = listDb();
    await makeService(db).list('tenant-1', {
      page: 1,
      pageSize: 20,
      source: 'ALL',
    });
    expect(findMany.mock.calls[0][0].where.source).toBeUndefined();
  });

  it('filters the delivery report by business date (occurredAt)', async () => {
    const { db, findMany } = listDb();
    await makeService(db).list('tenant-1', {
      page: 1,
      pageSize: 20,
      source: 'EXTERNAL_PARTNER',
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(findMany.mock.calls[0][0].where.AND).toEqual([
      {
        OR: [
          {
            occurredAt: {
              gte: new Date('2026-12-01'),
              lt: new Date('2026-12-31'),
            },
          },
          {
            occurredAt: null,
            createdAt: {
              gte: new Date('2026-12-01'),
              lt: new Date('2026-12-31'),
            },
          },
        ],
      },
    ]);
  });

  it('detail presents a Pepsa-sent parcel with settlement state, no fake customer', async () => {
    const db = {
      order: {
        findFirst: vi.fn().mockResolvedValue({
          ...external,
          externalSettlementLine: {
            settlementId: 'settlement-1',
            settlement: { status: 'COMPLETED' },
          },
        }),
      },
    };
    const result: any = await makeService(db).detail('tenant-1', 'ext-1');
    expect(result).toMatchObject({
      recordKind: 'DELIVERY_REPORT',
      isCustomerOrder: false,
      customer: null,
      customerId: null,
      riderName: 'Ada Rider',
      settlementStatus: 'SETTLED',
      settlementId: 'settlement-1',
    });
    expect(result.dispatcher).toBeUndefined();
    expect(result.externalSettlementLine).toBeUndefined();
  });

  it('detail keeps customer orders as customer orders', async () => {
    const db = {
      order: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'o1',
          source: 'CUSTOMER_LINK',
          status: 'ACCEPTED',
          customer: { id: 'c1', name: 'Customer' },
          dispatcher: null,
          externalSettlementLine: null,
        }),
      },
    };
    const result: any = await makeService(db).detail('tenant-1', 'o1');
    expect(result).toMatchObject({
      recordKind: 'CUSTOMER_ORDER',
      isCustomerOrder: true,
      settlementStatus: null,
    });
    expect(result.customer).toEqual({ id: 'c1', name: 'Customer' });
  });
});
