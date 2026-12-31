import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../../core/database/prisma.service.js';
import {
  isPaymentOutcomeUnknown,
  PaymentService,
} from '../../integrations/payment/payment.service.js';

/**
 * Track 2 — admin-generated external (partner) orders + settlement.
 *
 * Orders are record-only: source EXTERNAL_PARTNER, status RECORDED,
 * paymentStatus NOT_REQUIRED until a settlement completes (then PAID).
 * RECORDED is excluded from every dispatch/manifest/open-pool eligibility
 * whitelist (those only accept VENDOR_DIRECT/READY and CUSTOMER_LINK/
 * ACCEPTED+PAID), so these orders can never be dispatched.
 *
 * Rider money is RECORD-ONLY: the dispatcher's revenue-share percentage is
 * snapshotted on the batch/order and earnings are reported, but no wallet
 * is credited here (settlement-wallet credit vs rider main-wallet debit
 * mismatch is an open owner decision).
 *
 * Settlement money path: claim orders in one transaction
 * (ExternalSettlementLine.orderId is unique — the double-settle lock),
 * then Pepsa Pay settlement credit with idempotency key
 * `external-settlement:{settlementId}`, external_user_id = tenantId,
 * source_type external_partner. Unknown outcome stays PENDING and is
 * reconciled by retrying with the SAME key; never FAILED on timeout.
 */

export const MAX_EXTERNAL_ORDER_COUNT = 1000;
export const MAX_AMOUNT_PER_ORDER_MINOR = 100_000_000; // ₦1,000,000
export const MAX_EXTERNAL_TOTAL_MINOR = 2_000_000_000; // ₦20,000,000
/** Clock-skew allowance for the occurredAt future check. */
export const OCCURRED_AT_FUTURE_SKEW_MS = 5 * 60_000;
/** Optional distance per external order, capped at 2,000 km. */
export const MAX_DISTANCE_METRES_PER_ORDER = 2_000_000;

export function parseDistanceMetresPerOrder(body: Body): number | null {
  const raw = body.distanceMetresPerOrder;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_DISTANCE_METRES_PER_ORDER
  )
    throw new BadRequestException(
      `distanceMetresPerOrder must be an integer between 0 and ${MAX_DISTANCE_METRES_PER_ORDER}`,
    );
  return value;
}

/**
 * Business date/time of the external deliveries in a batch. Admin picks it
 * at generation (Africa/Lagos wall time in the UI, sent as a UTC instant);
 * it must be today or in the past. Omitted means now.
 */
export function parseOccurredAt(
  body: Body,
  now: Date = new Date(),
): { occurredAt: Date; explicit: boolean } {
  const raw = str(body, 'occurredAt', 'orderDateTime', 'businessDateTime');
  if (!raw) return { occurredAt: now, explicit: false };
  const occurredAt = new Date(raw);
  if (Number.isNaN(occurredAt.getTime()))
    throw new UnprocessableEntityException(
      'occurredAt must be a valid date/time',
    );
  if (occurredAt.getTime() > now.getTime() + OCCURRED_AT_FUTURE_SKEW_MS)
    throw new UnprocessableEntityException(
      'occurredAt cannot be in the future; use today or a previous date/time',
    );
  return { occurredAt, explicit: true };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Body = Record<string, unknown>;

function str(body: Body, ...keys: string[]): string {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value);
  }
  return '';
}

function int(body: Body, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = body[key];
    if (value === undefined || value === null || value === '') continue;
    const parsed = typeof value === 'number' ? value : Number(value);
    return parsed;
  }
  return undefined;
}

function requireUuid(value: string, field: string): string {
  if (!UUID_RE.test(value))
    throw new BadRequestException(`${field} must be a valid UUID`);
  return value;
}

function pageParams(query: URLSearchParams) {
  const page = Number(query.get('page') ?? 1);
  const pageSize = Number(query.get('pageSize') ?? 25);
  if (!Number.isInteger(page) || page < 1)
    throw new BadRequestException('page must be a positive integer');
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new BadRequestException('pageSize must be a positive integer');
  return { page, pageSize: Math.min(100, pageSize) };
}

export function riderEarningsMinor(
  amountMinor: number,
  revenueSharePct: unknown,
): number {
  const pct = Number(revenueSharePct ?? 0);
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return Math.round((amountMinor * pct) / 100);
}

function serializeBatch(batch: any) {
  if (!batch) return batch;
  // Three disjoint buckets that always sum to the batch:
  //   settled + claimedUnsettled (claimed by a PENDING/FAILED settlement)
  //   + available (not yet claimed) = count, and likewise for amounts.
  // "Unsettled" alone is ambiguous — it is claimedUnsettled + available —
  // so consumers must label which bucket they show.
  const claimedUnsettledCount = batch.claimedCount - batch.settledCount;
  const availableCount = batch.count - batch.claimedCount;
  return {
    ...batch,
    revenueSharePct: Number(batch.revenueSharePct),
    unsettledCount: batch.count - batch.settledCount,
    availableCount,
    availableAmountMinor: availableCount * batch.amountPerOrderMinor,
    claimedUnsettledCount,
    claimedUnsettledAmountMinor:
      claimedUnsettledCount * batch.amountPerOrderMinor,
    unsettledAmountMinor: batch.totalAmountMinor - batch.settledAmountMinor,
    distanceMetresPerOrder: batch.distanceMetresPerOrder ?? null,
    totalDistanceMetres:
      batch.distanceMetresPerOrder === null ||
      batch.distanceMetresPerOrder === undefined
        ? null
        : batch.distanceMetresPerOrder * batch.count,
  };
}

function serializeOrder(order: any) {
  if (!order) return order;
  const { externalSettlementLine, ...rest } = order;
  const line = externalSettlementLine ?? null;
  return {
    ...rest,
    revenueSharePct:
      order.revenueSharePct === null || order.revenueSharePct === undefined
        ? null
        : Number(order.revenueSharePct),
    riderEarningsMinor: riderEarningsMinor(
      order.amountMinor ?? 0,
      order.revenueSharePct,
    ),
    riderPayoutStatus: 'RECORD_ONLY',
    settlementStatus: !line
      ? 'UNSETTLED'
      : line.settlement?.status === 'COMPLETED'
        ? 'SETTLED'
        : 'PENDING_SETTLEMENT',
    // Distinguishes claimed-but-not-completed orders (invisible to a plain
    // "unsettled" list) from orders still available to claim. A FAILED
    // claim stays claimed until its settlement is retried to completion.
    settlementClaimStatus: !line
      ? null
      : line.settlement?.status === 'COMPLETED'
        ? 'COMPLETED'
        : (line.settlement?.status ?? 'PENDING'),
    availableForSettlement: !line,
    settlementId: line?.settlementId ?? null,
  };
}

@Injectable()
export class ExternalOrdersService {
  constructor(
    private readonly db: PrismaService,
    private readonly payment: PaymentService,
  ) {}

  private tenantWhere(query: URLSearchParams, scopedVendorIds?: string[]) {
    const vendorId = query.get('vendorId')?.trim() || undefined;
    if (vendorId) requireUuid(vendorId, 'vendorId');
    if (vendorId) return { tenantId: vendorId };
    if (scopedVendorIds?.length) return { tenantId: { in: scopedVendorIds } };
    return {};
  }

  // ---------------------------------------------------------------- generate
  async generate(
    actorId: string,
    idempotencyKey: string,
    body: Body,
    requestId?: string,
  ) {
    const vendorId = requireUuid(str(body, 'vendorId', 'tenantId'), 'vendorId');
    const partnerId = str(body, 'partnerId');
    const partnerName = str(body, 'partnerName');
    const dispatcherId = requireUuid(str(body, 'dispatcherId'), 'dispatcherId');
    const reason = str(body, 'reason');
    const note = str(body, 'note') || undefined;
    const count = int(body, 'count', 'quantity');
    const amountPerOrderMinor = int(
      body,
      'amountPerOrderMinor',
      'amountMinor',
      'rateMinor',
    );
    if (!partnerId) throw new BadRequestException('partnerId is required');
    if (!partnerName) throw new BadRequestException('partnerName is required');
    if (!reason) throw new BadRequestException('reason is required');
    if (
      count === undefined ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_EXTERNAL_ORDER_COUNT
    )
      throw new BadRequestException(
        `count must be an integer between 1 and ${MAX_EXTERNAL_ORDER_COUNT}`,
      );
    if (
      amountPerOrderMinor === undefined ||
      !Number.isInteger(amountPerOrderMinor) ||
      amountPerOrderMinor < 1 ||
      amountPerOrderMinor > MAX_AMOUNT_PER_ORDER_MINOR
    )
      throw new BadRequestException(
        'amountPerOrderMinor must be a positive integer within the per-order cap',
      );
    const { occurredAt, explicit: occurredAtExplicit } = parseOccurredAt(body);
    const distanceMetresPerOrder = parseDistanceMetresPerOrder(body);
    const totalAmountMinor = count * amountPerOrderMinor;
    if (totalAmountMinor > MAX_EXTERNAL_TOTAL_MINOR)
      throw new BadRequestException(
        'Batch total exceeds the external-order total cap',
      );

    const rawReferences = Array.isArray(body.externalReferences)
      ? body.externalReferences.map((value) => String(value).trim())
      : undefined;
    const prefix = str(body, 'externalReferencePrefix') || undefined;
    if (rawReferences) {
      if (rawReferences.length !== count)
        throw new BadRequestException(
          'externalReferences must contain exactly count references',
        );
      if (rawReferences.some((ref) => !ref || ref.length > 120))
        throw new BadRequestException(
          'externalReferences must be non-empty and at most 120 characters',
        );
      if (new Set(rawReferences).size !== rawReferences.length)
        throw new BadRequestException('externalReferences must be unique');
    }
    if (prefix && prefix.length > 100)
      throw new BadRequestException(
        'externalReferencePrefix must be at most 100 characters',
      );
    const references =
      rawReferences ??
      (prefix
        ? Array.from(
            { length: count },
            (_, index) => `${prefix}-${String(index + 1).padStart(4, '0')}`,
          )
        : Array.from({ length: count }, () => undefined));

    const assertGenerateReplayMatches = async (existing: any) => {
      if (
        existing.tenantId !== vendorId ||
        existing.partnerId !== partnerId ||
        existing.partnerName !== partnerName ||
        existing.dispatcherId !== dispatcherId ||
        existing.count !== count ||
        existing.amountPerOrderMinor !== amountPerOrderMinor ||
        (existing.externalReferencePrefix ?? undefined) !== prefix ||
        (existing.note ?? undefined) !== note ||
        (existing.distanceMetresPerOrder ?? null) !== distanceMetresPerOrder ||
        (occurredAtExplicit &&
          new Date(existing.occurredAt ?? existing.createdAt).getTime() !==
            occurredAt.getTime())
      )
        throw new ConflictException('Idempotency key conflict');
      if (rawReferences) {
        const orders = await this.db.order.findMany({
          where: { generationBatchId: existing.id },
          select: { externalReference: true },
          orderBy: { createdAt: 'asc' },
        });
        const stored = orders.map((order: any) => order.externalReference);
        if (
          stored.length !== rawReferences.length ||
          stored.some(
            (reference: string, index: number) =>
              reference !== rawReferences[index],
          )
        )
          throw new ConflictException('Idempotency key conflict');
      }
    };

    const existing = await this.db.externalOrderBatch.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      await assertGenerateReplayMatches(existing);
      return this.batchResult(existing, true);
    }

    const vendor = await this.db.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, status: true, businessName: true },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status !== 'APPROVED')
      throw new BadRequestException(
        'External orders can only be generated for an APPROVED vendor',
      );
    const dispatcher = await this.db.dispatcher.findFirst({
      where: { id: dispatcherId, tenantId: vendorId },
      include: { approvedRevision: true },
    });
    if (!dispatcher)
      throw new NotFoundException('Dispatcher not found for this vendor');
    if (dispatcher.status !== 'APPROVED')
      throw new BadRequestException('Dispatcher is not APPROVED');
    if (!dispatcher.riderUserId)
      throw new BadRequestException(
        'Dispatcher has no linked rider account (riderUserId)',
      );
    if (!dispatcher.approvedRevision)
      throw new BadRequestException(
        'Dispatcher has no approved revision (revenue share unknown)',
      );
    const revenueSharePct = Number(dispatcher.approvedRevision.revenueSharePct);
    if (
      !Number.isFinite(revenueSharePct) ||
      revenueSharePct < 0 ||
      revenueSharePct > 100
    )
      throw new BadRequestException('Dispatcher revenue share is invalid');

    const batchId = randomUUID();
    const orderIds = Array.from({ length: count }, () => randomUUID());
    try {
      const batch = await this.db.$transaction(async (tx: any) => {
        const created = await tx.externalOrderBatch.create({
          data: {
            id: batchId,
            tenantId: vendorId,
            partnerId,
            partnerName,
            dispatcherId,
            riderUserId: dispatcher.riderUserId,
            revenueSharePct: revenueSharePct.toFixed(2),
            count,
            amountPerOrderMinor,
            totalAmountMinor,
            currency: 'NGN',
            status: 'GENERATED',
            externalReferencePrefix: prefix,
            distanceMetresPerOrder,
            occurredAt,
            note,
            reason,
            idempotencyKey,
            createdById: actorId,
          },
        });
        await tx.order.createMany({
          data: orderIds.map((id, index) => ({
            id,
            tenantId: vendorId,
            publicReference: `EXT-${randomBytes(8).toString('hex').toUpperCase()}`,
            source: 'EXTERNAL_PARTNER',
            status: 'RECORDED',
            paymentStatus: 'NOT_REQUIRED',
            sender: {
              name: partnerName,
              partnerId,
              source: 'EXTERNAL_PARTNER',
            },
            receiver: { name: 'External partner delivery', partnerId },
            pickup: {},
            delivery: {},
            orderType: 'external_partner',
            handling: 'GENERAL',
            parcelMetadata: {
              source: 'EXTERNAL_PARTNER',
              partnerId,
              partnerName,
              generationBatchId: batchId,
              recordOnly: true,
            },
            itemDescription: `${partnerName} external order`,
            deliveryStatus: 'RECORDED',
            amountMinor: amountPerOrderMinor,
            currency: 'NGN',
            partnerId,
            partnerName,
            generationBatchId: batchId,
            externalReference: references[index],
            dispatcherId,
            riderUserId: dispatcher.riderUserId,
            revenueSharePct: revenueSharePct.toFixed(2),
            distanceMetres: distanceMetresPerOrder,
            occurredAt,
            createdById: actorId,
          })),
        });
        await tx.auditEvent.create({
          data: {
            tenantId: vendorId,
            actorId,
            action: 'admin.external_orders.generated',
            subjectId: batchId,
            requestId,
            metadata: {
              partnerId,
              partnerName,
              dispatcherId,
              riderUserId: dispatcher.riderUserId,
              count,
              amountPerOrderMinor,
              totalAmountMinor,
              occurredAt: occurredAt.toISOString(),
              distanceMetresPerOrder,
              reason,
            },
          },
        });
        return created;
      });
      return { ...serializeBatch(batch), orderIds, replayed: false };
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const replay = await this.db.externalOrderBatch.findUnique({
          where: { idempotencyKey },
        });
        if (replay) {
          await assertGenerateReplayMatches(replay);
          return this.batchResult(replay, true);
        }
        throw new ConflictException(
          'An external reference already exists for this vendor and partner',
        );
      }
      throw error;
    }
  }

  private async batchResult(batch: any, replayed: boolean) {
    const orders = await this.db.order.findMany({
      where: { generationBatchId: batch.id },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    return {
      ...serializeBatch(batch),
      orderIds: orders.map((order: any) => order.id),
      replayed,
    };
  }

  // ------------------------------------------------------------------- lists
  async listOrders(query: URLSearchParams, scopedVendorIds?: string[]) {
    const { page, pageSize } = pageParams(query);
    const partnerId = query.get('partnerId')?.trim() || undefined;
    const batchId = query.get('batchId')?.trim() || undefined;
    const dispatcherId = query.get('dispatcherId')?.trim() || undefined;
    const riderUserId = query.get('riderUserId')?.trim() || undefined;
    const status = query.get('status')?.trim() || undefined;
    const paymentStatus = query.get('paymentStatus')?.trim() || undefined;
    const settled = query.get('settled')?.trim() || undefined;
    const settlementState = query.get('settlementState')?.trim() || undefined;
    const search = query.get('search')?.trim() || undefined;
    if (batchId) requireUuid(batchId, 'batchId');
    if (dispatcherId) requireUuid(dispatcherId, 'dispatcherId');
    if (riderUserId) requireUuid(riderUserId, 'riderUserId');
    if (status && status !== 'RECORDED')
      throw new BadRequestException(
        'status must be RECORDED for external orders',
      );
    if (paymentStatus && !['NOT_REQUIRED', 'PAID'].includes(paymentStatus))
      throw new BadRequestException('Invalid paymentStatus filter');
    if (settled && !['true', 'false'].includes(settled))
      throw new BadRequestException('settled must be true or false');
    // settlementState is the precise filter; settled=true/false is kept for
    // compatibility (false = available/unclaimed only, NOT all unsettled).
    //   available        no settlement line yet (claimable)
    //   claimed_pending  claimed by a PENDING settlement
    //   claimed_failed   claimed by a FAILED settlement (retry that one)
    //   claimed          claimed_pending + claimed_failed
    //   unsettled        available + claimed (everything not COMPLETED)
    //   settled          claimed by a COMPLETED settlement
    const settlementStates = [
      'available',
      'claimed_pending',
      'claimed_failed',
      'claimed',
      'unsettled',
      'settled',
    ];
    if (settlementState && !settlementStates.includes(settlementState))
      throw new BadRequestException(
        `settlementState must be one of ${settlementStates.join(', ')}`,
      );
    if (settled && settlementState)
      throw new BadRequestException(
        'Provide settled or settlementState, not both',
      );
    const lineStatus = (status: string) => ({
      externalSettlementLine: { settlement: { status } },
    });
    const settlementWhere =
      settlementState === 'available' || settled === 'false'
        ? { externalSettlementLine: null }
        : settlementState === 'settled' || settled === 'true'
          ? lineStatus('COMPLETED')
          : settlementState === 'claimed_pending'
            ? lineStatus('PENDING')
            : settlementState === 'claimed_failed'
              ? lineStatus('FAILED')
              : settlementState === 'claimed'
                ? {
                    externalSettlementLine: {
                      settlement: { status: { in: ['PENDING', 'FAILED'] } },
                    },
                  }
                : settlementState === 'unsettled'
                  ? {
                      OR: [
                        { externalSettlementLine: null },
                        {
                          externalSettlementLine: {
                            settlement: {
                              status: { in: ['PENDING', 'FAILED'] },
                            },
                          },
                        },
                      ],
                    }
                  : {};
    const where: any = {
      ...this.tenantWhere(query, scopedVendorIds),
      source: 'EXTERNAL_PARTNER',
      ...(partnerId ? { partnerId } : {}),
      ...(batchId ? { generationBatchId: batchId } : {}),
      ...(dispatcherId ? { dispatcherId } : {}),
      ...(riderUserId ? { riderUserId } : {}),
      ...(status ? { status } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
      // AND-wrapped so the unsettled OR cannot collide with search's OR.
      ...(Object.keys(settlementWhere).length
        ? { AND: [settlementWhere] }
        : {}),
      ...(search
        ? {
            OR: [
              { publicReference: { contains: search, mode: 'insensitive' } },
              { externalReference: { contains: search, mode: 'insensitive' } },
              { partnerName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [items, total, aggregate] = await this.db.$transaction([
      this.db.order.findMany({
        where,
        include: {
          externalSettlementLine: {
            select: {
              settlementId: true,
              settlement: { select: { status: true } },
            },
          },
        },
        orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.order.count({ where }),
      this.db.order.aggregate({
        where,
        _sum: { amountMinor: true },
        _count: { _all: true },
      }),
    ]);
    return {
      items: items.map(serializeOrder),
      total,
      page,
      pageSize,
      totalAmountMinor: aggregate._sum.amountMinor ?? 0,
      asOf: new Date().toISOString(),
    };
  }

  async listBatches(query: URLSearchParams, scopedVendorIds?: string[]) {
    const { page, pageSize } = pageParams(query);
    const partnerId = query.get('partnerId')?.trim() || undefined;
    const status = query.get('status')?.trim() || undefined;
    if (
      status &&
      !['GENERATED', 'PARTIALLY_SETTLED', 'SETTLED', 'VOID'].includes(status)
    )
      throw new BadRequestException('Invalid batch status filter');
    const where: any = {
      ...this.tenantWhere(query, scopedVendorIds),
      ...(partnerId ? { partnerId } : {}),
      ...(status ? { status } : {}),
    };
    const [items, total] = await this.db.$transaction([
      this.db.externalOrderBatch.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.externalOrderBatch.count({ where }),
    ]);
    return {
      items: items.map(serializeBatch),
      total,
      page,
      pageSize,
      asOf: new Date().toISOString(),
    };
  }

  async listSettlements(query: URLSearchParams, scopedVendorIds?: string[]) {
    const { page, pageSize } = pageParams(query);
    const partnerId = query.get('partnerId')?.trim() || undefined;
    const batchId = query.get('batchId')?.trim() || undefined;
    const status = query.get('status')?.trim() || undefined;
    if (batchId) requireUuid(batchId, 'batchId');
    if (status && !['PENDING', 'COMPLETED', 'FAILED'].includes(status))
      throw new BadRequestException('Invalid settlement status filter');
    const where: any = {
      ...this.tenantWhere(query, scopedVendorIds),
      ...(partnerId ? { partnerId } : {}),
      ...(batchId ? { batchId } : {}),
      ...(status ? { status } : {}),
    };
    const [items, total] = await this.db.$transaction([
      this.db.externalSettlement.findMany({
        where,
        include: { batch: { select: { occurredAt: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.externalSettlement.count({ where }),
    ]);
    return {
      items: items.map((item: any) => ({
        ...item,
        batchOccurredAt: item.batch?.occurredAt ?? null,
      })),
      total,
      page,
      pageSize,
      asOf: new Date().toISOString(),
    };
  }

  async listDispatchers(query: URLSearchParams) {
    const vendorId = requireUuid(
      query.get('vendorId')?.trim() ?? '',
      'vendorId',
    );
    const eligibleOnly = query.get('eligibleOnly') !== 'false';
    const rows = await this.db.dispatcher.findMany({
      where: {
        tenantId: vendorId,
        ...(eligibleOnly
          ? { status: 'APPROVED', riderUserId: { not: null } }
          : {}),
      },
      include: { approvedRevision: true, latestRevision: true },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    return {
      vendorId,
      items: rows.map((row: any) => {
        const revision = row.approvedRevision ?? row.latestRevision;
        return {
          dispatcherId: row.id,
          tenantId: row.tenantId,
          status: row.status,
          availability: row.availability,
          riderUserId: row.riderUserId,
          riderProvisioningStatus: row.riderProvisioningStatus,
          riderAccountStatus: row.riderAccountStatus,
          firstName: revision?.firstName ?? null,
          lastName: revision?.lastName ?? null,
          name: revision
            ? `${revision.firstName} ${revision.lastName}`.trim()
            : null,
          phone: revision?.phone ?? null,
          city: revision?.city ?? null,
          state: revision?.state ?? null,
          vehicleType: revision?.vehicleType ?? null,
          plateNumber: revision?.plateNumber ?? null,
          revenueSharePct:
            revision?.revenueSharePct === undefined ||
            revision?.revenueSharePct === null
              ? null
              : Number(revision.revenueSharePct),
          eligible:
            row.status === 'APPROVED' &&
            Boolean(row.riderUserId) &&
            Boolean(row.approvedRevision),
        };
      }),
      asOf: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------- settlement
  async settlementTenant(settlementId: string): Promise<string> {
    requireUuid(settlementId, 'settlementId');
    const settlement = await this.db.externalSettlement.findUnique({
      where: { id: settlementId },
      select: { tenantId: true },
    });
    if (!settlement) throw new NotFoundException('Settlement not found');
    return settlement.tenantId;
  }

  async createSettlement(
    actorId: string,
    idempotencyKey: string,
    body: Body,
    requestId?: string,
    evidence?: { dualControlBypass?: 'admin.super' },
  ) {
    const vendorId = requireUuid(str(body, 'vendorId', 'tenantId'), 'vendorId');
    const partnerId = str(body, 'partnerId');
    const batchId = str(body, 'batchId') || undefined;
    const fundingReference = str(body, 'fundingReference');
    const reason = str(body, 'reason');
    const approvalReference = str(body, 'approvalReference') || undefined;
    const quantity = int(body, 'quantity', 'count');
    const orderIds = Array.isArray(body.orderIds)
      ? [...new Set(body.orderIds.map((value) => String(value).trim()))]
      : undefined;
    if (!partnerId) throw new BadRequestException('partnerId is required');
    if (!fundingReference)
      throw new BadRequestException(
        'fundingReference is required (record where the partner funding came from)',
      );
    if (!reason) throw new BadRequestException('reason is required');
    if (batchId) requireUuid(batchId, 'batchId');
    if (orderIds) {
      if (!orderIds.length || orderIds.length > MAX_EXTERNAL_ORDER_COUNT)
        throw new BadRequestException(
          `orderIds must contain between 1 and ${MAX_EXTERNAL_ORDER_COUNT} orders`,
        );
      orderIds.forEach((id) => requireUuid(id, 'orderIds[]'));
    }
    if (
      quantity !== undefined &&
      (!Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > MAX_EXTERNAL_ORDER_COUNT)
    )
      throw new BadRequestException(
        `quantity must be an integer between 1 and ${MAX_EXTERNAL_ORDER_COUNT}`,
      );
    if (!orderIds && quantity === undefined && !batchId)
      throw new BadRequestException(
        'Provide orderIds, quantity, or batchId to select orders to settle',
      );

    // Same key must mean same payload: a replay asking for a different
    // vendor/partner/batch/quantity/order set is a conflict, never a
    // silent return of (or second attempt on) the original settlement.
    const assertSettlementReplayMatches = async (existing: any) => {
      if (
        existing.tenantId !== vendorId ||
        existing.partnerId !== partnerId ||
        existing.fundingReference !== fundingReference ||
        (existing.batchId ?? undefined) !== batchId ||
        (quantity !== undefined && existing.orderCount !== quantity) ||
        (orderIds !== undefined && existing.orderCount !== orderIds.length)
      )
        throw new ConflictException('Idempotency key conflict');
      if (orderIds !== undefined) {
        const lines = await this.db.externalSettlementLine.findMany({
          where: { settlementId: existing.id },
        });
        const claimed = new Set(lines.map((line: any) => line.orderId));
        if (
          claimed.size !== orderIds.length ||
          orderIds.some((id) => !claimed.has(id))
        )
          throw new ConflictException('Idempotency key conflict');
      }
    };

    const existing = await this.db.externalSettlement.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      await assertSettlementReplayMatches(existing);
      if (existing.status === 'COMPLETED')
        return { ...existing, replayed: true };
      // Same admin idempotency key after an unknown/failed attempt: reconcile
      // the SAME settlement (same Pay key), never claim a second set.
      return this.attemptSettlementCredit(
        existing.id,
        actorId,
        requestId,
        evidence,
      );
    }

    const vendor = await this.db.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, status: true, paymentProvisioning: true },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status !== 'APPROVED')
      throw new BadRequestException(
        'External settlement requires an APPROVED vendor',
      );
    if (vendor.paymentProvisioning !== 'ACTIVE')
      throw new BadRequestException(
        'Vendor payment provisioning is not ACTIVE; settlement wallet credit would fail',
      );
    if (batchId) {
      const batch = await this.db.externalOrderBatch.findFirst({
        where: { id: batchId, tenantId: vendorId, partnerId },
        select: { id: true, status: true },
      });
      if (!batch)
        throw new NotFoundException(
          'External order batch not found for this vendor and partner',
        );
      if (batch.status === 'VOID')
        throw new BadRequestException('External order batch is VOID');
    }

    const settlementId = randomUUID();
    let claimed: any;
    try {
      claimed = await this.db.$transaction(
        async (tx: any) => {
          const orders = await tx.order.findMany({
            where: {
              tenantId: vendorId,
              source: 'EXTERNAL_PARTNER',
              status: 'RECORDED',
              paymentStatus: 'NOT_REQUIRED',
              partnerId,
              externalSettlementLine: null,
              ...(batchId ? { generationBatchId: batchId } : {}),
              ...(orderIds ? { id: { in: orderIds } } : {}),
            },
            select: {
              id: true,
              amountMinor: true,
              partnerName: true,
              generationBatchId: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            ...(orderIds
              ? {}
              : quantity !== undefined
                ? { take: quantity }
                : { take: MAX_EXTERNAL_ORDER_COUNT + 1 }),
          });
          if (orderIds && orders.length !== orderIds.length)
            throw new ConflictException(
              `Only ${orders.length} of ${orderIds.length} orders are unsettled external orders for this vendor and partner`,
            );
          if (quantity !== undefined && orders.length !== quantity)
            throw new ConflictException(
              `Only ${orders.length} unsettled external orders are available; ${quantity} requested`,
            );
          if (!orders.length)
            throw new ConflictException(
              'No unsettled external orders match this selection',
            );
          if (orders.length > MAX_EXTERNAL_ORDER_COUNT)
            throw new BadRequestException(
              `Selection exceeds ${MAX_EXTERNAL_ORDER_COUNT} orders; settle in parts`,
            );
          // Server-side total only; any client-supplied total is ignored.
          const totalAmountMinor = orders.reduce(
            (sum: number, order: any) => sum + (order.amountMinor ?? 0),
            0,
          );
          if (
            totalAmountMinor < 1 ||
            totalAmountMinor > MAX_EXTERNAL_TOTAL_MINOR
          )
            throw new BadRequestException(
              'Settlement total is outside the permitted range',
            );
          const settlement = await tx.externalSettlement.create({
            data: {
              id: settlementId,
              tenantId: vendorId,
              partnerId,
              partnerName: orders[0].partnerName,
              batchId,
              fundingReference,
              reason,
              orderCount: orders.length,
              totalAmountMinor,
              currency: 'NGN',
              status: 'PENDING',
              approvalReference,
              idempotencyKey,
              createdById: actorId,
            },
          });
          await tx.externalSettlementLine.createMany({
            data: orders.map((order: any) => ({
              settlementId,
              orderId: order.id,
              amountMinor: order.amountMinor ?? 0,
            })),
          });
          const perBatch = new Map<string, number>();
          for (const order of orders) {
            if (order.generationBatchId)
              perBatch.set(
                order.generationBatchId,
                (perBatch.get(order.generationBatchId) ?? 0) + 1,
              );
          }
          for (const [generationBatchId, claimedCount] of perBatch) {
            await tx.externalOrderBatch.update({
              where: { id: generationBatchId },
              data: { claimedCount: { increment: claimedCount } },
            });
          }
          await tx.auditEvent.create({
            data: {
              tenantId: vendorId,
              actorId,
              action: 'admin.external_settlement.claimed',
              subjectId: settlementId,
              requestId,
              metadata: {
                partnerId,
                batchId: batchId ?? null,
                orderCount: orders.length,
                totalAmountMinor,
                fundingReference,
                approvalReference: approvalReference ?? null,
                ...(evidence?.dualControlBypass
                  ? {
                      dualControlBypass: evidence.dualControlBypass,
                      bypassBasis: 'admin.super',
                    }
                  : {}),
                reason,
              },
            },
          });
          return settlement;
        },
        { timeout: 30_000 },
      );
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const replay = await this.db.externalSettlement.findUnique({
          where: { idempotencyKey },
        });
        if (replay) {
          await assertSettlementReplayMatches(replay);
          if (replay.status === 'COMPLETED')
            return { ...replay, replayed: true };
          return this.attemptSettlementCredit(
            replay.id,
            actorId,
            requestId,
            evidence,
          );
        }
        throw new ConflictException(
          'One or more orders were already claimed by another settlement',
        );
      }
      throw error;
    }
    return this.attemptSettlementCredit(
      claimed.id,
      actorId,
      requestId,
      evidence,
    );
  }

  async retrySettlement(
    actorId: string,
    settlementId: string,
    requestId?: string,
    evidence?: { dualControlBypass?: 'admin.super' },
  ) {
    requireUuid(settlementId, 'settlementId');
    const settlement = await this.db.externalSettlement.findUnique({
      where: { id: settlementId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found');
    if (settlement.status === 'COMPLETED')
      return { ...settlement, replayed: true };
    return this.attemptSettlementCredit(
      settlementId,
      actorId,
      requestId,
      evidence,
    );
  }

  private async attemptSettlementCredit(
    settlementId: string,
    actorId: string,
    requestId?: string,
    evidence?: { dualControlBypass?: 'admin.super' },
  ) {
    const bypassAudit = evidence?.dualControlBypass
      ? {
          dualControlBypass: evidence.dualControlBypass,
          bypassBasis: 'admin.super',
        }
      : {};
    const settlement = await this.db.externalSettlement.findUnique({
      where: { id: settlementId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found');
    if (settlement.status === 'COMPLETED')
      return { ...settlement, replayed: true };

    // Conditional claim of this attempt: if a concurrent attempt already
    // completed the settlement, do not resurrect it to PENDING or count
    // another attempt — replay the completed row instead.
    const claimedAttempt = await this.db.externalSettlement.updateMany({
      where: { id: settlementId, status: { not: 'COMPLETED' } },
      data: { attempts: { increment: 1 }, lastError: null, status: 'PENDING' },
    });
    if (claimedAttempt.count === 0) {
      const current = await this.db.externalSettlement.findUnique({
        where: { id: settlementId },
      });
      if (!current) throw new NotFoundException('Settlement not found');
      return { ...current, replayed: true };
    }

    const creditKey = `external-settlement:${settlementId}`;
    let credit: any;
    try {
      credit = await this.payment.settlementCredit(
        {
          external_user_id: settlement.tenantId,
          amount: (settlement.totalAmountMinor / 100).toFixed(2),
          currency: settlement.currency,
          source_reference: creditKey,
          source_type: 'external_partner',
          metadata: {
            settlementId,
            vendorId: settlement.tenantId,
            partnerId: settlement.partnerId,
            partnerName: settlement.partnerName,
            fundingReference: settlement.fundingReference,
            orderCount: settlement.orderCount,
            batchId: settlement.batchId ?? null,
          },
        },
        creditKey,
      );
    } catch (error) {
      const status =
        error instanceof HttpException ? error.getStatus() : undefined;
      const unknown =
        isPaymentOutcomeUnknown(error) || status === undefined || status >= 500;
      const message =
        error instanceof Error ? error.message : 'Settlement credit failed';
      // Conditional on not-COMPLETED: a concurrent attempt may have won
      // while this one was in flight; its COMPLETED state (and the batch
      // counters it incremented) must never be overwritten by a loser.
      const settleLoser = async () => {
        const current = await this.db.externalSettlement.findUnique({
          where: { id: settlementId },
        });
        return current?.status === 'COMPLETED'
          ? { ...current, replayed: true, outcomeUnknown: false }
          : null;
      };
      if (unknown) {
        // Provider may have credited. Stay PENDING; retry reconciles with
        // the same Pay idempotency key. Never report FAILED on timeout.
        const pending = await this.db.externalSettlement.updateMany({
          where: { id: settlementId, status: { not: 'COMPLETED' } },
          data: { status: 'PENDING', lastError: message },
        });
        if (pending.count === 0) return settleLoser();
        await this.audit(
          settlement.tenantId,
          actorId,
          'admin.external_settlement.outcome_unknown',
          settlementId,
          requestId,
          { message, ...bypassAudit },
        );
        const current = await this.db.externalSettlement.findUnique({
          where: { id: settlementId },
        });
        return { ...current, outcomeUnknown: true };
      }
      const failed = await this.db.externalSettlement.updateMany({
        where: { id: settlementId, status: { not: 'COMPLETED' } },
        data: { status: 'FAILED', lastError: message },
      });
      if (failed.count === 0) return settleLoser();
      await this.audit(
        settlement.tenantId,
        actorId,
        'admin.external_settlement.failed',
        settlementId,
        requestId,
        { message, status, ...bypassAudit },
      );
      const current = await this.db.externalSettlement.findUnique({
        where: { id: settlementId },
      });
      return { ...current, outcomeUnknown: false };
    }

    const paymentReference = String(
      credit?.entry_id ?? credit?.entryId ?? creditKey,
    );
    const completed = await this.db.$transaction(
      async (tx: any) => {
        // Compare-and-swap completion, FIRST in the transaction: only the
        // attempt that flips status to COMPLETED may mark orders PAID and
        // increment batch settledCount/settledAmountMinor. Concurrent
        // retries/completions lose the CAS (count 0) and replay the row,
        // so batch counters can never be incremented twice for one
        // settlement. (The old read-check-then-increment let two
        // concurrent transactions both pass the check under READ
        // COMMITTED and both increment.)
        const completedAt = new Date();
        const won = await tx.externalSettlement.updateMany({
          where: { id: settlementId, status: { not: 'COMPLETED' } },
          data: {
            status: 'COMPLETED',
            paymentReference,
            lastError: null,
            completedAt,
          },
        });
        if (won.count === 0) {
          const current = await tx.externalSettlement.findUnique({
            where: { id: settlementId },
          });
          return { ...current, replayed: true };
        }
        const lines = await tx.externalSettlementLine.findMany({
          where: { settlementId },
          include: {
            order: {
              select: { id: true, generationBatchId: true, occurredAt: true },
            },
          },
        });
        const orderIds = lines.map((line: any) => line.orderId);
        await tx.order.updateMany({
          where: { id: { in: orderIds } },
          data: { paymentStatus: 'PAID' },
        });
        const batchOccurredAt = settlement.batchId
          ? ((
              await tx.externalOrderBatch.findUnique({
                where: { id: settlement.batchId },
                select: { occurredAt: true },
              })
            )?.occurredAt ?? null)
          : null;
        const entryOccurredAt =
          batchOccurredAt ??
          lines
            .map((line: any) => line.order.occurredAt)
            .filter(Boolean)
            .sort(
              (a: Date, b: Date) =>
                new Date(a).getTime() - new Date(b).getTime(),
            )[0] ??
          null;
        await tx.vendorSettlementEntry.upsert({
          where: {
            tenantId_source_sourceReference: {
              tenantId: settlement.tenantId,
              source: 'EXTERNAL_PARTNER',
              sourceReference: settlementId,
            },
          },
          update: {
            status: 'COMPLETED',
            paymentReference,
            occurredAt: entryOccurredAt,
            completedAt: new Date(),
          },
          create: {
            tenantId: settlement.tenantId,
            source: 'EXTERNAL_PARTNER',
            sourceReference: settlementId,
            counterpartyId: settlement.partnerId,
            counterpartyName: settlement.partnerName,
            partnerId: settlement.partnerId,
            totalAmountMinor: settlement.totalAmountMinor,
            earningsMinor: settlement.totalAmountMinor,
            currency: settlement.currency,
            status: 'COMPLETED',
            paymentReference,
            occurredAt: entryOccurredAt,
            completedAt: new Date(),
          },
        });
        const perBatch = new Map<string, { count: number; amount: number }>();
        for (const line of lines) {
          const generationBatchId = line.order.generationBatchId;
          if (!generationBatchId) continue;
          const entry = perBatch.get(generationBatchId) ?? {
            count: 0,
            amount: 0,
          };
          entry.count += 1;
          entry.amount += line.amountMinor;
          perBatch.set(generationBatchId, entry);
        }
        for (const [generationBatchId, entry] of perBatch) {
          const batch = await tx.externalOrderBatch.update({
            where: { id: generationBatchId },
            data: {
              settledCount: { increment: entry.count },
              settledAmountMinor: { increment: entry.amount },
            },
          });
          if (batch.status !== 'VOID') {
            await tx.externalOrderBatch.update({
              where: { id: generationBatchId },
              data: {
                status:
                  batch.settledCount >= batch.count
                    ? 'SETTLED'
                    : batch.settledCount > 0
                      ? 'PARTIALLY_SETTLED'
                      : 'GENERATED',
              },
            });
          }
        }
        const done = await tx.externalSettlement.findUnique({
          where: { id: settlementId },
        });
        await tx.auditEvent.create({
          data: {
            tenantId: settlement.tenantId,
            actorId,
            action: 'admin.external_settlement.completed',
            subjectId: settlementId,
            requestId,
            metadata: {
              partnerId: settlement.partnerId,
              orderCount: settlement.orderCount,
              totalAmountMinor: settlement.totalAmountMinor,
              fundingReference: settlement.fundingReference,
              paymentReference,
              ...bypassAudit,
            },
          },
        });
        return done;
      },
      { timeout: 30_000 },
    );
    return { ...completed, outcomeUnknown: false };
  }

  private async audit(
    tenantId: string,
    actorId: string,
    action: string,
    subjectId: string,
    requestId: string | undefined,
    metadata: Record<string, unknown>,
  ) {
    await this.db.auditEvent.create({
      data: {
        tenantId,
        actorId,
        action,
        subjectId,
        requestId,
        metadata: metadata as never,
      },
    });
  }

  // ----------------------------------------------------------- rider earnings
  async riderExternalEarnings(query: URLSearchParams) {
    const riderUserId = requireUuid(
      query.get('riderUserId')?.trim() ?? query.get('riderId')?.trim() ?? '',
      'riderUserId',
    );
    const { page, pageSize } = pageParams(query);
    const from = query.get('from')?.trim() || undefined;
    const to = query.get('to')?.trim() || undefined;
    const fromDate = from ? new Date(from) : undefined;
    const toDate = to ? new Date(to) : undefined;
    if (fromDate && Number.isNaN(fromDate.getTime()))
      throw new BadRequestException('from must be a valid date');
    if (toDate && Number.isNaN(toDate.getTime()))
      throw new BadRequestException('to must be a valid date');
    const where: any = {
      riderUserId,
      source: 'EXTERNAL_PARTNER',
      ...(fromDate || toDate
        ? {
            occurredAt: {
              ...(fromDate ? { gte: fromDate } : {}),
              ...(toDate ? { lt: toDate } : {}),
            },
          }
        : {}),
    };
    const [items, total, allRows] = await this.db.$transaction([
      this.db.order.findMany({
        where,
        include: {
          externalSettlementLine: {
            select: {
              settlementId: true,
              settlement: { select: { status: true } },
            },
          },
        },
        orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.order.count({ where }),
      this.db.order.findMany({
        where,
        select: {
          amountMinor: true,
          distanceMetres: true,
          revenueSharePct: true,
          paymentStatus: true,
          externalSettlementLine: {
            select: { settlement: { select: { status: true } } },
          },
        },
      }),
    ]);
    const totals = {
      orderCount: allRows.length,
      totalAmountMinor: 0,
      earningsMinor: 0,
      settledOrderCount: 0,
      settledEarningsMinor: 0,
      pendingSettlementOrderCount: 0,
      pendingSettlementEarningsMinor: 0,
      unsettledOrderCount: 0,
      unsettledEarningsMinor: 0,
      distanceMetres: 0,
      distanceKnownCount: 0,
    };
    for (const row of allRows as any[]) {
      const earnings = riderEarningsMinor(
        row.amountMinor ?? 0,
        row.revenueSharePct,
      );
      totals.totalAmountMinor += row.amountMinor ?? 0;
      if (row.distanceMetres !== null && row.distanceMetres !== undefined) {
        totals.distanceMetres += row.distanceMetres;
        totals.distanceKnownCount += 1;
      }
      totals.earningsMinor += earnings;
      const lineStatus = row.externalSettlementLine?.settlement?.status;
      if (lineStatus === 'COMPLETED') {
        totals.settledOrderCount += 1;
        totals.settledEarningsMinor += earnings;
      } else if (lineStatus) {
        totals.pendingSettlementOrderCount += 1;
        totals.pendingSettlementEarningsMinor += earnings;
      } else {
        totals.unsettledOrderCount += 1;
        totals.unsettledEarningsMinor += earnings;
      }
    }
    return {
      riderUserId,
      payoutStatus: 'RECORD_ONLY',
      currency: 'NGN',
      items: (items as any[]).map(serializeOrder),
      total,
      page,
      pageSize,
      totals,
      asOf: new Date().toISOString(),
    };
  }
}
