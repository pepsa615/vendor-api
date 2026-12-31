import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PaymentOutcomeUnknownError } from '../../integrations/payment/payment.service.js';
import {
  ExternalOrdersService,
  parseDistanceMetresPerOrder,
  parseOccurredAt,
  riderEarningsMinor,
} from './external-orders.service.js';

const VENDOR = '11111111-1111-4111-8111-111111111111';
const DISPATCHER = '22222222-2222-4222-8222-222222222222';
const RIDER = '33333333-3333-4333-8333-333333333333';

function fakeDb() {
  const state: any = {
    vendor: {
      id: VENDOR,
      status: 'APPROVED',
      businessName: 'Vendor Ltd',
      paymentProvisioning: 'ACTIVE',
    },
    dispatcher: {
      id: DISPATCHER,
      tenantId: VENDOR,
      status: 'APPROVED',
      availability: true,
      riderUserId: RIDER,
      riderProvisioningStatus: 'ACTIVE',
      riderAccountStatus: 'ACTIVE',
      updatedAt: new Date(),
      approvedRevision: {
        firstName: 'Ada',
        lastName: 'Rider',
        phone: '08030000000',
        city: 'Lagos',
        state: 'Lagos',
        vehicleType: 'motorcycle',
        plateNumber: 'ABC-123',
        revenueSharePct: '80.00',
      },
      latestRevision: null,
    },
    batches: [] as any[],
    orders: [] as any[],
    settlements: [] as any[],
    lines: [] as any[],
    entries: [] as any[],
    audits: [] as any[],
  };

  const lineFor = (orderId: string) => {
    const line = state.lines.find((row: any) => row.orderId === orderId);
    if (!line) return null;
    const settlement = state.settlements.find(
      (row: any) => row.id === line.settlementId,
    );
    return { ...line, settlement: { status: settlement?.status } };
  };
  const matchOrder = (order: any, where: any = {}): boolean => {
    for (const [key, value] of Object.entries(where)) {
      if (key === 'AND') {
        if (!(value as any[]).every((clause) => matchOrder(order, clause)))
          return false;
        continue;
      }
      if (key === 'OR') {
        // Search OR clauses are ignored (no search in these tests); the
        // settlementState=unsettled OR is matched for real.
        const clauses = value as any[];
        if (clauses.some((clause) => 'externalSettlementLine' in clause)) {
          if (!clauses.some((clause) => matchOrder(order, clause)))
            return false;
        }
        continue;
      }
      if (key === 'externalSettlementLine') {
        const line = lineFor(order.id);
        if (value === null && line) return false;
        const wanted = (value as any)?.settlement?.status;
        if (wanted && typeof wanted === 'object' && 'in' in wanted) {
          if (!line || !wanted.in.includes(line.settlement?.status))
            return false;
        } else if (wanted && line?.settlement?.status !== wanted) return false;
        continue;
      }
      if (value && typeof value === 'object' && 'in' in (value as any)) {
        if (!(value as any).in.includes(order[key])) return false;
        continue;
      }
      if (value && typeof value === 'object') continue;
      if (order[key] !== value) return false;
    }
    return true;
  };
  const project = (row: any, select: any) => {
    if (!select) return { ...row };
    const out: any = {};
    for (const key of Object.keys(select)) {
      if (key === 'externalSettlementLine') {
        out.externalSettlementLine = lineFor(row.id);
      } else if (key === 'order') {
        out.order = project(
          state.orders.find((order: any) => order.id === row.orderId),
          select.order.select,
        );
      } else out[key] = row[key];
    }
    return out;
  };
  const applyUpdate = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && 'increment' in (value as any))
        row[key] = (row[key] ?? 0) + (value as any).increment;
      else row[key] = value;
    }
    row.updatedAt = new Date();
    return { ...row };
  };

  const db: any = {
    vendor: { findUnique: vi.fn(async () => state.vendor) },
    dispatcher: {
      findFirst: vi.fn(async () => state.dispatcher),
      findMany: vi.fn(async () => [state.dispatcher]),
    },
    externalOrderBatch: {
      findUnique: vi.fn(async ({ where }: any) => {
        const row = where.id
          ? state.batches.find((item: any) => item.id === where.id)
          : state.batches.find(
              (item: any) => item.idempotencyKey === where.idempotencyKey,
            );
        return row ? { ...row } : null;
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const row = state.batches.find(
          (item: any) =>
            item.id === where.id &&
            item.tenantId === where.tenantId &&
            item.partnerId === where.partnerId,
        );
        return row ? { id: row.id, status: row.status } : null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = {
          claimedCount: 0,
          settledCount: 0,
          settledAmountMinor: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.batches.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) =>
        applyUpdate(
          state.batches.find((row: any) => row.id === where.id),
          data,
        ),
      ),
      findMany: vi.fn(async () =>
        state.batches.map((row: any) => ({ ...row })),
      ),
      count: vi.fn(async () => state.batches.length),
    },
    order: {
      createMany: vi.fn(async ({ data }: any) => {
        for (const row of data)
          state.orders.push({
            createdAt: new Date(),
            updatedAt: new Date(),
            ...row,
          });
        return { count: data.length };
      }),
      findMany: vi.fn(async (args: any = {}) => {
        let rows = state.orders.filter((order: any) =>
          matchOrder(order, args.where),
        );
        if (args.take)
          rows = rows.slice(args.skip ?? 0, (args.skip ?? 0) + args.take);
        return rows.map((row: any) =>
          args.select
            ? project(row, args.select)
            : { ...row, externalSettlementLine: lineFor(row.id) },
        );
      }),
      count: vi.fn(
        async ({ where }: any) =>
          state.orders.filter((order: any) => matchOrder(order, where)).length,
      ),
      aggregate: vi.fn(async ({ where }: any) => {
        const rows = state.orders.filter((order: any) =>
          matchOrder(order, where),
        );
        return {
          _sum: {
            amountMinor: rows.reduce(
              (sum: number, row: any) => sum + (row.amountMinor ?? 0),
              0,
            ),
          },
          _count: { _all: rows.length },
        };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const rows = state.orders.filter((order: any) =>
          matchOrder(order, where),
        );
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
    externalSettlement: {
      findUnique: vi.fn(async ({ where }: any) => {
        const row = where.id
          ? state.settlements.find((item: any) => item.id === where.id)
          : state.settlements.find(
              (item: any) => item.idempotencyKey === where.idempotencyKey,
            );
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = {
          attempts: 0,
          paymentReference: null,
          lastError: null,
          completedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.settlements.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) =>
        applyUpdate(
          state.settlements.find((row: any) => row.id === where.id),
          data,
        ),
      ),
      // Atomic check-and-set (synchronous body, like a single SQL UPDATE):
      // this is what makes the CAS tests meaningful.
      updateMany: vi.fn(({ where, data }: any) => {
        const row = state.settlements.find((item: any) => item.id === where.id);
        if (!row) return Promise.resolve({ count: 0 });
        if (where.status?.not && row.status === where.status.not)
          return Promise.resolve({ count: 0 });
        if (typeof where.status === 'string' && row.status !== where.status)
          return Promise.resolve({ count: 0 });
        applyUpdate(row, data);
        return Promise.resolve({ count: 1 });
      }),
      findMany: vi.fn(async ({ include }: any = {}) =>
        state.settlements.map((row: any) => ({
          ...row,
          ...(include?.batch
            ? {
                batch: state.batches.find(
                  (batch: any) => batch.id === row.batchId,
                )
                  ? {
                      occurredAt: state.batches.find(
                        (batch: any) => batch.id === row.batchId,
                      ).occurredAt,
                    }
                  : null,
              }
            : {}),
        })),
      ),
      count: vi.fn(async () => state.settlements.length),
    },
    externalSettlementLine: {
      createMany: vi.fn(async ({ data }: any) => {
        for (const row of data) {
          if (state.lines.some((line: any) => line.orderId === row.orderId)) {
            const error: any = new Error('unique orderId');
            error.code = 'P2002';
            throw error;
          }
          state.lines.push({ id: `line-${state.lines.length}`, ...row });
        }
        return { count: data.length };
      }),
      findMany: vi.fn(async ({ where, include }: any) =>
        state.lines
          .filter((row: any) => row.settlementId === where.settlementId)
          .map((row: any) =>
            include?.order
              ? {
                  ...row,
                  order: project(
                    state.orders.find((order: any) => order.id === row.orderId),
                    include.order.select,
                  ),
                }
              : { ...row },
          ),
      ),
    },
    vendorSettlementEntry: {
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const key = where.tenantId_source_sourceReference;
        const existing = state.entries.find(
          (row: any) =>
            row.tenantId === key.tenantId &&
            row.source === key.source &&
            row.sourceReference === key.sourceReference,
        );
        if (existing) return applyUpdate(existing, update);
        const row = { id: `entry-${state.entries.length}`, ...create };
        state.entries.push(row);
        return { ...row };
      }),
    },
    auditEvent: {
      create: vi.fn(async ({ data }: any) => {
        state.audits.push(data);
        return data;
      }),
    },
    $transaction: vi.fn(async (arg: any) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(db),
    ),
  };
  return { db, state };
}

function setup(creditImpl?: any) {
  const { db, state } = fakeDb();
  const payment = {
    settlementCredit: vi.fn(
      creditImpl ??
        (async () => ({ entry_id: 'pay-entry-1', status: 'settled' })),
    ),
  };
  const service = new ExternalOrdersService(db as never, payment as never);
  return { service, state, payment };
}

const generateBody = {
  vendorId: VENDOR,
  partnerId: 'partner-gig',
  partnerName: 'GIG',
  dispatcherId: DISPATCHER,
  count: 100,
  amountPerOrderMinor: 10_000,
  externalReferencePrefix: 'GIG',
  reason: 'partner orders delivered off-platform',
};

describe('ExternalOrdersService', () => {
  it('generates record-only orders with revenue-share snapshot and replay safety', async () => {
    const { service, state } = setup();
    const batch: any = await service.generate('admin-1', 'gen-1', generateBody);
    expect(batch.count).toBe(100);
    expect(batch.totalAmountMinor).toBe(1_000_000);
    expect(batch.revenueSharePct).toBe(80);
    expect(batch.orderIds).toHaveLength(100);
    expect(state.orders).toHaveLength(100);
    expect(state.orders[0]).toMatchObject({
      source: 'EXTERNAL_PARTNER',
      status: 'RECORDED',
      paymentStatus: 'NOT_REQUIRED',
      partnerId: 'partner-gig',
      partnerName: 'GIG',
      externalReference: 'GIG-0001',
      dispatcherId: DISPATCHER,
      riderUserId: RIDER,
      amountMinor: 10_000,
    });
    const replay: any = await service.generate(
      'admin-1',
      'gen-1',
      generateBody,
    );
    expect(replay.replayed).toBe(true);
    expect(replay.id).toBe(batch.id);
    expect(state.orders).toHaveLength(100);
    await expect(
      service.generate('admin-1', 'gen-1', { ...generateBody, count: 50 }),
    ).rejects.toThrow('Idempotency key conflict');
    await expect(
      service.generate('admin-1', 'gen-2', { ...generateBody, count: 1001 }),
    ).rejects.toThrow('count must be');
  });

  it('rejects a future occurredAt with 422 and accepts today/past', async () => {
    const now = new Date('2026-12-30T14:10:00.000Z');
    expect(parseOccurredAt({}, now)).toEqual({
      occurredAt: now,
      explicit: false,
    });
    expect(
      parseOccurredAt(
        { occurredAt: '2026-12-29T09:30:00.000Z' },
        now,
      ).occurredAt.toISOString(),
    ).toBe('2026-12-29T09:30:00.000Z');
    // Within 5-minute clock skew is allowed.
    expect(
      parseOccurredAt({ occurredAt: '2026-12-30T14:14:00.000Z' }, now).explicit,
    ).toBe(true);
    try {
      parseOccurredAt({ occurredAt: '2026-12-31T00:00:00.000Z' }, now);
      expect.unreachable();
    } catch (error: any) {
      expect(error.getStatus()).toBe(422);
      expect(error.message).toContain('cannot be in the future');
    }
    expect(() => parseOccurredAt({ occurredAt: 'not-a-date' }, now)).toThrow(
      'valid date/time',
    );
    const { service, state } = setup();
    await expect(
      service.generate('admin-1', 'gen-future', {
        ...generateBody,
        occurredAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(state.batches).toHaveLength(0);
  });

  it('stores occurredAt on batch, orders and settlement entry', async () => {
    const { service, state } = setup();
    const occurredAt = '2026-12-28T08:15:00.000Z';
    const batch: any = await service.generate('admin-1', 'gen-dated', {
      ...generateBody,
      count: 3,
      occurredAt,
    });
    expect(new Date(batch.occurredAt).toISOString()).toBe(occurredAt);
    expect(
      state.orders.every(
        (order: any) => new Date(order.occurredAt).toISOString() === occurredAt,
      ),
    ).toBe(true);
    const settlement: any = await service.createSettlement(
      'admin-1',
      'settle-dated',
      {
        vendorId: VENDOR,
        partnerId: 'partner-gig',
        batchId: batch.id,
        quantity: 2,
        fundingReference: 'GIG-PAY-DATED',
        reason: 'dated settlement',
      },
    );
    expect(settlement.status).toBe('COMPLETED');
    expect(new Date(state.entries[0].occurredAt).toISOString()).toBe(
      occurredAt,
    );
    const listed: any = await service.listSettlements(new URLSearchParams());
    expect(new Date(listed.items[0].batchOccurredAt).toISOString()).toBe(
      occurredAt,
    );
    // Default (omitted) occurredAt is approximately now.
    const undated: any = await service.generate('admin-1', 'gen-now', {
      ...generateBody,
      count: 1,
    });
    expect(
      Math.abs(Date.now() - new Date(undated.occurredAt).getTime()),
    ).toBeLessThan(60_000);
  });

  it('settles partially with server-side total, then the remainder; double-settle is blocked', async () => {
    const { service, state, payment } = setup();
    const batch: any = await service.generate('admin-1', 'gen-1', generateBody);
    const settlement: any = await service.createSettlement(
      'admin-1',
      'settle-1',
      {
        vendorId: VENDOR,
        partnerId: 'partner-gig',
        batchId: batch.id,
        quantity: 60,
        totalAmountMinor: 1, // client total must be ignored
        fundingReference: 'GIG-PAY-001',
        reason: 'weekly settlement',
        approvalReference: 'approval-1',
      },
    );
    expect(settlement.status).toBe('COMPLETED');
    expect(settlement.orderCount).toBe(60);
    expect(settlement.totalAmountMinor).toBe(600_000);
    expect(payment.settlementCredit).toHaveBeenCalledWith(
      expect.objectContaining({
        external_user_id: VENDOR,
        amount: '6000.00',
        currency: 'NGN',
        source_type: 'external_partner',
        source_reference: `external-settlement:${settlement.id}`,
      }),
      `external-settlement:${settlement.id}`,
    );
    expect(
      state.orders.filter((order: any) => order.paymentStatus === 'PAID'),
    ).toHaveLength(60);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]).toMatchObject({
      source: 'EXTERNAL_PARTNER',
      sourceReference: settlement.id,
      partnerId: 'partner-gig',
      counterpartyName: 'GIG',
      totalAmountMinor: 600_000,
      earningsMinor: 600_000,
      status: 'COMPLETED',
    });
    expect(state.batches[0]).toMatchObject({
      status: 'PARTIALLY_SETTLED',
      claimedCount: 60,
      settledCount: 60,
      settledAmountMinor: 600_000,
    });

    const rest: any = await service.createSettlement('admin-1', 'settle-2', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      batchId: batch.id,
      fundingReference: 'GIG-PAY-002',
      reason: 'remainder',
    });
    expect(rest.orderCount).toBe(40);
    expect(state.batches[0].status).toBe('SETTLED');
    await expect(
      service.createSettlement('admin-1', 'settle-3', {
        vendorId: VENDOR,
        partnerId: 'partner-gig',
        batchId: batch.id,
        quantity: 1,
        fundingReference: 'GIG-PAY-003',
        reason: 'too much',
      }),
    ).rejects.toThrow('Only 0 unsettled');
    expect(state.entries).toHaveLength(2);
  });

  it('unknown credit outcome stays PENDING and retry reconciles with the same Pay key', async () => {
    let calls = 0;
    const { service, state, payment } = setup(async () => {
      calls += 1;
      if (calls === 1) throw new PaymentOutcomeUnknownError();
      return { entry_id: 'pay-entry-9', status: 'settled' };
    });
    await service.generate('admin-1', 'gen-1', {
      ...generateBody,
      count: 10,
    });
    const pending: any = await service.createSettlement('admin-1', 's-1', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      quantity: 10,
      fundingReference: 'FUND-1',
      reason: 'settle',
    });
    expect(pending.status).toBe('PENDING');
    expect(pending.outcomeUnknown).toBe(true);
    expect(
      state.orders.every(
        (order: any) => order.paymentStatus === 'NOT_REQUIRED',
      ),
    ).toBe(true);
    expect(state.entries).toHaveLength(0);

    const done: any = await service.retrySettlement('admin-1', pending.id);
    expect(done.status).toBe('COMPLETED');
    expect(done.attempts).toBe(2);
    const keys = payment.settlementCredit.mock.calls.map(
      (call: any[]) => call[1],
    );
    expect(keys).toEqual([
      `external-settlement:${pending.id}`,
      `external-settlement:${pending.id}`,
    ]);
    expect(state.entries).toHaveLength(1);
    // Retry after completion is a no-op replay.
    const replay: any = await service.retrySettlement('admin-1', pending.id);
    expect(replay.replayed).toBe(true);
    expect(payment.settlementCredit).toHaveBeenCalledTimes(2);
  });

  it('definitive credit rejection marks FAILED (retryable), fundingReference is required', async () => {
    let calls = 0;
    const { service } = setup(async () => {
      calls += 1;
      if (calls === 1)
        throw new HttpException('Settlement wallet not found', 404);
      return { entry_id: 'pay-entry-2', status: 'settled' };
    });
    await service.generate('admin-1', 'gen-1', { ...generateBody, count: 5 });
    await expect(
      service.createSettlement('admin-1', 's-0', {
        vendorId: VENDOR,
        partnerId: 'partner-gig',
        quantity: 5,
        reason: 'no funding ref',
      }),
    ).rejects.toThrow('fundingReference is required');
    const failed: any = await service.createSettlement('admin-1', 's-1', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      quantity: 5,
      fundingReference: 'FUND-1',
      reason: 'settle',
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.outcomeUnknown).toBe(false);
    const done: any = await service.retrySettlement('admin-1', failed.id);
    expect(done.status).toBe('COMPLETED');
  });

  it('reports record-only rider earnings split by settlement state', async () => {
    const { service } = setup();
    await service.generate('admin-1', 'gen-1', generateBody);
    await service.createSettlement('admin-1', 's-1', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      quantity: 25,
      fundingReference: 'FUND-1',
      reason: 'settle',
    });
    const earnings: any = await service.riderExternalEarnings(
      new URLSearchParams({ riderUserId: RIDER, pageSize: '5' }),
    );
    expect(earnings.payoutStatus).toBe('RECORD_ONLY');
    expect(earnings.items).toHaveLength(5);
    expect(earnings.items[0].riderEarningsMinor).toBe(8_000); // 80% of ₦100
    expect(earnings.totals).toMatchObject({
      orderCount: 100,
      totalAmountMinor: 1_000_000,
      earningsMinor: 800_000,
      settledOrderCount: 25,
      settledEarningsMinor: 200_000,
      unsettledOrderCount: 75,
      unsettledEarningsMinor: 600_000,
    });
    const dispatchers: any = await service.listDispatchers(
      new URLSearchParams({ vendorId: VENDOR }),
    );
    expect(dispatchers.items[0]).toMatchObject({
      dispatcherId: DISPATCHER,
      riderUserId: RIDER,
      revenueSharePct: 80,
      eligible: true,
    });
    const settled: any = await service.listOrders(
      new URLSearchParams({ vendorId: VENDOR, settled: 'true' }),
    );
    expect(settled.total).toBe(25);
    const unsettled: any = await service.listOrders(
      new URLSearchParams({ vendorId: VENDOR, settled: 'false' }),
    );
    expect(unsettled.total).toBe(75);
  });

  it('concurrent completion increments batch counters exactly once (CAS)', async () => {
    // First attempt fails definitively so the settlement sits FAILED with
    // its orders claimed; then two retries race and both credits succeed.
    let calls = 0;
    let releaseCredits!: () => void;
    const creditBarrier = new Promise<void>((resolve) => {
      releaseCredits = resolve;
    });
    const { service, state } = setup(async () => {
      calls += 1;
      if (calls === 1) throw new HttpException('wallet not found', 404);
      await creditBarrier;
      return { entry_id: 'pay-entry-race', status: 'settled' };
    });
    const batch: any = await service.generate('admin-1', 'gen-race', {
      ...generateBody,
      count: 31,
      amountPerOrderMinor: 55_000,
    });
    const failed: any = await service.createSettlement('admin-1', 's-race', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      batchId: batch.id,
      quantity: 31,
      fundingReference: 'FUND-RACE',
      reason: 'race',
    });
    expect(failed.status).toBe('FAILED');

    const first = service.retrySettlement('admin-1', failed.id);
    const second = service.retrySettlement('admin-1', failed.id);
    // Let both attempts pass the status check and reach the credit call.
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseCredits();
    const results: any[] = await Promise.all([first, second]);
    expect(results.every((row) => row.status === 'COMPLETED')).toBe(true);
    expect(results.filter((row) => row.replayed)).toHaveLength(1);
    // 31 x ₦550 exactly once — never 62 / ₦34,100.
    expect(state.batches[0]).toMatchObject({
      status: 'SETTLED',
      claimedCount: 31,
      settledCount: 31,
      settledAmountMinor: 31 * 55_000,
    });
    expect(state.entries).toHaveLength(1);
    expect(
      state.orders.filter((order: any) => order.paymentStatus === 'PAID'),
    ).toHaveLength(31);
    expect(
      state.audits.filter(
        (audit: any) => audit.action === 'admin.external_settlement.completed',
      ),
    ).toHaveLength(1);
  });

  it('a losing concurrent attempt cannot flip COMPLETED back to FAILED', async () => {
    let calls = 0;
    const { service, state } = setup(async () => {
      calls += 1;
      if (calls === 1) throw new PaymentOutcomeUnknownError();
      if (calls === 2) return { entry_id: 'pay-win', status: 'settled' };
      // Loser: only fail after the winner has completed.
      for (
        let i = 0;
        i < 200 && state.settlements[0].status !== 'COMPLETED';
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 1));
      throw new HttpException('wallet not found', 404);
    });
    await service.generate('admin-1', 'gen-loser', {
      ...generateBody,
      count: 4,
    });
    const pending: any = await service.createSettlement('admin-1', 's-loser', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      quantity: 4,
      fundingReference: 'FUND-LOSER',
      reason: 'loser',
    });
    expect(pending.status).toBe('PENDING');
    const results: any[] = await Promise.all([
      service.retrySettlement('admin-1', pending.id),
      service.retrySettlement('admin-1', pending.id),
    ]);
    expect(results.every((row) => row.status === 'COMPLETED')).toBe(true);
    expect(state.settlements[0].status).toBe('COMPLETED');
    expect(state.batches[0].settledCount).toBe(4);
    expect(state.batches[0].settledAmountMinor).toBe(40_000);
  });

  it('claimed pending/failed orders are visible distinctly from available', async () => {
    let calls = 0;
    const { service } = setup(async () => {
      calls += 1;
      if (calls === 1) throw new HttpException('wallet not found', 404);
      if (calls === 2) throw new PaymentOutcomeUnknownError();
      return { entry_id: 'pay-ok', status: 'settled' };
    });
    const batch: any = await service.generate('admin-1', 'gen-claimed', {
      ...generateBody,
      count: 10,
    });
    await service.createSettlement('admin-1', 's-failed', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      batchId: batch.id,
      quantity: 3,
      fundingReference: 'F1',
      reason: 'will fail',
    });
    await service.createSettlement('admin-1', 's-pending', {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      batchId: batch.id,
      quantity: 2,
      fundingReference: 'F2',
      reason: 'will pend',
    });

    const list = (params: Record<string, string>) =>
      service.listOrders(
        new URLSearchParams({ vendorId: VENDOR, pageSize: '100', ...params }),
      ) as Promise<any>;
    expect((await list({ settlementState: 'available' })).total).toBe(5);
    expect((await list({ settled: 'false' })).total).toBe(5);
    const claimedFailed = await list({ settlementState: 'claimed_failed' });
    expect(claimedFailed.total).toBe(3);
    expect(claimedFailed.items[0]).toMatchObject({
      settlementClaimStatus: 'FAILED',
      availableForSettlement: false,
    });
    const claimedPending = await list({ settlementState: 'claimed_pending' });
    expect(claimedPending.total).toBe(2);
    expect(claimedPending.items[0].settlementClaimStatus).toBe('PENDING');
    expect((await list({ settlementState: 'claimed' })).total).toBe(5);
    const unsettled = await list({ settlementState: 'unsettled' });
    expect(unsettled.total).toBe(10);
    expect(unsettled.totalAmountMinor).toBe(100_000);
    await expect(list({ settlementState: 'bogus' })).rejects.toThrow(
      'settlementState must be one of',
    );

    const batches: any = await service.listBatches(
      new URLSearchParams({ vendorId: VENDOR }),
    );
    expect(batches.items[0]).toMatchObject({
      count: 10,
      settledCount: 0,
      claimedCount: 5,
      availableCount: 5,
      availableAmountMinor: 50_000,
      claimedUnsettledCount: 5,
      claimedUnsettledAmountMinor: 50_000,
      unsettledCount: 10,
      unsettledAmountMinor: 100_000,
    });
  });

  it('idempotency replay with a different payload conflicts (settlement + generate)', async () => {
    const { service, state } = setup();
    const batch: any = await service.generate('admin-1', 'gen-idem', {
      ...generateBody,
      count: 10,
      note: 'original note',
    });
    // Generate: same key, different note/prefix/partnerName conflicts.
    await expect(
      service.generate('admin-1', 'gen-idem', {
        ...generateBody,
        count: 10,
        note: 'different note',
      }),
    ).rejects.toThrow('Idempotency key conflict');
    await expect(
      service.generate('admin-1', 'gen-idem', {
        ...generateBody,
        count: 10,
        note: 'original note',
        partnerName: 'Other Partner',
      }),
    ).rejects.toThrow('Idempotency key conflict');

    const settlement: any = await service.createSettlement(
      'admin-1',
      's-idem',
      {
        vendorId: VENDOR,
        partnerId: 'partner-gig',
        batchId: batch.id,
        quantity: 4,
        fundingReference: 'FUND-IDEM',
        reason: 'settle four',
      },
    );
    expect(settlement.status).toBe('COMPLETED');
    const replayBody = {
      vendorId: VENDOR,
      partnerId: 'partner-gig',
      batchId: batch.id,
      fundingReference: 'FUND-IDEM',
      reason: 'settle four',
    };
    // Identical replay returns the original.
    const replay: any = await service.createSettlement('admin-1', 's-idem', {
      ...replayBody,
      quantity: 4,
    });
    expect(replay).toMatchObject({ id: settlement.id, replayed: true });
    // Different quantity / batch / vendor / order set all conflict, and
    // none of them claims or credits anything new.
    await expect(
      service.createSettlement('admin-1', 's-idem', {
        ...replayBody,
        quantity: 5,
      }),
    ).rejects.toThrow('Idempotency key conflict');
    await expect(
      service.createSettlement('admin-1', 's-idem', {
        ...replayBody,
        batchId: '44444444-4444-4444-8444-444444444444',
        quantity: 4,
      }),
    ).rejects.toThrow('Idempotency key conflict');
    await expect(
      service.createSettlement('admin-1', 's-idem', {
        ...replayBody,
        vendorId: '55555555-5555-4555-8555-555555555555',
        quantity: 4,
      }),
    ).rejects.toThrow('Idempotency key conflict');
    const otherOrderIds = state.orders
      .filter((order: any) => order.paymentStatus === 'NOT_REQUIRED')
      .slice(0, 4)
      .map((order: any) => order.id);
    await expect(
      service.createSettlement('admin-1', 's-idem', {
        ...replayBody,
        orderIds: otherOrderIds,
      }),
    ).rejects.toThrow('Idempotency key conflict');
    expect(state.settlements).toHaveLength(1);
    expect(state.batches[0].settledCount).toBe(4);
  });

  it('stores optional distance per order on batch+orders, validates cap, replay matches', async () => {
    expect(parseDistanceMetresPerOrder({})).toBeNull();
    expect(parseDistanceMetresPerOrder({ distanceMetresPerOrder: 0 })).toBe(0);
    expect(
      parseDistanceMetresPerOrder({ distanceMetresPerOrder: 2_000_000 }),
    ).toBe(2_000_000);
    for (const bad of [-1, 2_000_001, 1.5, 'x'])
      expect(() =>
        parseDistanceMetresPerOrder({ distanceMetresPerOrder: bad }),
      ).toThrow('distanceMetresPerOrder');
    const { service, state } = setup();
    const batch: any = await service.generate('admin-1', 'gen-dist', {
      ...generateBody,
      count: 3,
      distanceMetresPerOrder: 12_500,
    });
    expect(batch.distanceMetresPerOrder).toBe(12_500);
    expect(batch.totalDistanceMetres).toBe(37_500);
    expect(state.orders.every((o: any) => o.distanceMetres === 12_500)).toBe(
      true,
    );
    expect(state.audits.at(-1).metadata.distanceMetresPerOrder).toBe(12_500);
    await expect(
      service.generate('admin-1', 'gen-dist', {
        ...generateBody,
        count: 3,
        distanceMetresPerOrder: 9_000,
      }),
    ).rejects.toThrow('Idempotency key conflict');
    const noDist: any = await service.generate('admin-1', 'gen-nodist', {
      ...generateBody,
      count: 1,
    });
    expect(noDist.distanceMetresPerOrder).toBeNull();
    expect(noDist.totalDistanceMetres).toBeNull();
    const earnings: any = await service.riderExternalEarnings(
      new URLSearchParams({ riderUserId: RIDER }),
    );
    expect(earnings.totals.distanceMetres).toBe(37_500);
    expect(earnings.totals.distanceKnownCount).toBe(3);
  });

  it('rider amount is read-only: share snapshot at generation, earnings derived, no edit path', async () => {
    const { service, state } = setup();
    await service.generate('admin-1', 'gen-ro', { ...generateBody, count: 2 });
    // No mutation surface for existing external orders/amounts.
    for (const name of [
      'updateOrder',
      'editOrder',
      'updateBatch',
      'editBatch',
      'updateAmount',
    ])
      expect((service as any)[name]).toBeUndefined();
    expect(state.orders[0].revenueSharePct).toBe('80.00');
    expect(
      riderEarningsMinor(
        state.orders[0].amountMinor,
        state.orders[0].revenueSharePct,
      ),
    ).toBe(8_000);
    // Changing dispatcher share afterwards does not rewrite the snapshot.
    state.dispatcher.approvedRevision.revenueSharePct = '50.00';
    const earnings: any = await service.riderExternalEarnings(
      new URLSearchParams({ riderUserId: RIDER }),
    );
    expect(earnings.totals.earningsMinor).toBe(16_000);
  });
});
