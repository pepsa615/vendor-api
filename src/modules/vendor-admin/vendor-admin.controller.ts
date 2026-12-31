import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  AdminReviewGuard,
  type AdminActor,
} from '../admin-review/admin-review.guard.js';
import { VendorAdminService } from './vendor-admin.service.js';
import { AdminReviewService } from '../admin-review/admin-review.service.js';
import { PeopleService } from '../people/people.service.js';
import { DispatcherProvisioningService } from '../dispatcher-provisioning/dispatcher-provisioning.service.js';
import { ExternalOrdersService } from '../external-orders/external-orders.service.js';

type AdminRequest = Request & { adminActor: AdminActor };

/** Only these critical operations may use the signed super-admin bypass. */
export const DUAL_CONTROL_BYPASS_OPERATIONS: ReadonlySet<string> = new Set([
  'external-settlement-create',
  'external-settlement-retry',
]);

/**
 * Critical-operation evidence: recent MFA plus either an approved
 * dual-control request or the signed admin.super bypass claim, the latter
 * only for allowlisted external-settlement operations. A bypass flag in
 * the unsigned request body never counts.
 */
export function assertCriticalEvidence(
  actor: AdminActor,
  operation: string,
  body: Record<string, unknown>,
): { approvalReference: string; dualControlBypass?: 'admin.super' } {
  if (!actor.mfaVerified)
    throw new ForbiddenException('Recent MFA evidence is required');
  const bypass = actor.dualControlBypass === 'admin.super';
  if (body.dualControlBypass !== undefined && !bypass)
    throw new ForbiddenException(
      'Dual-control bypass must come from signed actor evidence',
    );
  if (bypass && !DUAL_CONTROL_BYPASS_OPERATIONS.has(operation))
    throw new ForbiddenException(
      'Super-admin dual-control bypass is not permitted for this operation',
    );
  if (!actor.approvalId && !bypass)
    throw new ForbiddenException('Approved dual-control evidence is required');
  const approvalReference =
    actor.approvalId ?? `super-admin-bypass:${actor.actorId}`;
  if (body.approvalReference && body.approvalReference !== approvalReference)
    throw new ForbiddenException(
      'Approval reference does not match actor evidence',
    );
  body.approvalReference = approvalReference;
  return {
    approvalReference,
    ...(bypass && !actor.approvalId
      ? { dualControlBypass: 'admin.super' as const }
      : {}),
  };
}

const operations = [
  ['overview-read', 'GET', 'vendor.dashboard.read', 'low'],
  ['vendors-list', 'GET', 'vendor.businesses.read', 'medium'],
  ['vendors-detail', 'GET', 'vendor.businesses.read', 'medium'],
  ['operations-read', 'GET', 'vendor.operations.read', 'medium'],
  ['performance-read', 'GET', 'vendor.performance.read', 'medium'],
  ['correlation-search', 'GET', 'vendor.operations.read', 'high'],
  ['operational-health-read', 'GET', 'vendor.exceptions.operate', 'high'],
  ['finance-read', 'GET', 'vendor.finance.read', 'high'],
  ['exceptions-read', 'GET', 'vendor.exceptions.operate', 'high'],
  ['exception-resolve', 'POST', 'vendor.exceptions.operate', 'high'],
  ['delivery-replay', 'POST', 'vendor.exceptions.operate', 'high'],
  ['audit-read', 'GET', 'vendor.audit.read', 'medium'],
  ['reviews-read', 'GET', 'vendor.businesses.read', 'medium'],
  ['vendor-application-detail', 'GET', 'vendor.businesses.review', 'high'],
  ['vendor-application-document', 'GET', 'vendor.businesses.review', 'high'],
  ['vendor-application-review', 'POST', 'vendor.businesses.review', 'high'],
  ['dispatchers-read', 'GET', 'vendor.dispatchers.review', 'high'],
  ['dispatcher-review-detail', 'GET', 'vendor.dispatchers.review', 'high'],
  ['dispatcher-review-document', 'GET', 'vendor.dispatchers.review', 'high'],
  ['dispatcher-review', 'POST', 'vendor.dispatchers.review', 'high'],
  ['rider-provisioning-list', 'GET', 'vendor.dispatchers.review', 'high'],
  ['rider-provisioning-retry', 'POST', 'vendor.dispatchers.review', 'high'],
  ['vendor-suspend', 'POST', 'vendor.businesses.status', 'critical'],
  ['vendor-reactivate', 'POST', 'vendor.businesses.status', 'critical'],
  ['vendor-dispatch-freeze', 'POST', 'vendor.businesses.status', 'critical'],
  ['vendor-dispatch-unfreeze', 'POST', 'vendor.businesses.status', 'critical'],
  ['sessions-revoke', 'POST', 'vendor.businesses.status', 'critical'],
  ['provisioning-list', 'GET', 'vendor.integrations.payment.read', 'medium'],
  [
    'provisioning-retry',
    'POST',
    'vendor.integrations.payment.manage',
    'critical',
  ],
  ['fee-policies-list', 'GET', 'vendor.fees.read', 'medium'],
  ['fee-policy-simulate', 'POST', 'vendor.fees.read', 'medium'],
  ['fee-policy-create', 'POST', 'vendor.fees.manage', 'critical'],
  ['fee-policy-activate', 'POST', 'vendor.fees.manage', 'critical'],
  ['fee-policy-retire', 'POST', 'vendor.fees.manage', 'critical'],
  ['fee-assessment-adjust', 'POST', 'vendor.fees.manage', 'critical'],
  ['fee-report', 'GET', 'vendor.finance.read', 'high'],
  ['external-orders-list', 'GET', 'vendor.external-orders.read', 'high'],
  ['external-batches-list', 'GET', 'vendor.external-orders.read', 'high'],
  ['external-settlement-list', 'GET', 'vendor.external-orders.read', 'high'],
  ['vendor-dispatchers-list', 'GET', 'vendor.external-orders.read', 'high'],
  ['external-orders-generate', 'POST', 'vendor.external-orders.manage', 'high'],
  [
    'external-settlement-create',
    'POST',
    'vendor.external-orders.manage',
    'critical',
  ],
  [
    'external-settlement-retry',
    'POST',
    'vendor.external-orders.manage',
    'critical',
  ],
] as const;

@UseGuards(AdminReviewGuard)
@Controller({ path: 'internal/admin/v1', version: VERSION_NEUTRAL })
export class VendorAdminController {
  constructor(
    private readonly service: VendorAdminService,
    private readonly reviews: AdminReviewService,
    private readonly people: PeopleService,
    private readonly riderProvisioning: DispatcherProvisioningService,
    private readonly externalOrders: ExternalOrdersService,
  ) {}

  @Get('health') health() {
    return { status: 'available', checkedAt: new Date().toISOString() };
  }
  @Get('platform-capabilities') capabilities() {
    return {
      version: '1',
      operations: operations.map(([key, method, permission, risk]) => ({
        key,
        method,
        permission,
        risk,
      })),
    };
  }
  @Get('operations/:operation') async read(
    @Req() request: AdminRequest,
    @Param('operation') operation: string,
    @Query() query: Record<string, string>,
  ) {
    this.authorize(request.adminActor, operation, 'GET');
    const params = new URLSearchParams(query);
    await this.service.auditRead(
      request.adminActor.actorId,
      operation,
      request.adminActor.requestId,
      params.get('vendorId') ?? undefined,
    );
    if (operation === 'overview-read') return this.service.overview();
    if (operation === 'vendors-list')
      return this.service.vendors(params, request.adminActor.vendorIds);
    if (operation === 'vendors-detail') {
      const id = params.get('vendorId');
      if (!id) throw new BadRequestException('vendorId is required');
      this.assertVendorScope(request.adminActor, id);
      return this.service.vendor(id);
    }
    if (
      operation === 'vendor-application-detail' ||
      operation === 'vendor-application-document'
    ) {
      const applicationId = params.get('applicationId');
      if (!applicationId)
        throw new BadRequestException('applicationId is required');
      const detail = await this.reviews.detail(applicationId);
      this.assertVendorScope(request.adminActor, detail.tenantId);
      if (operation === 'vendor-application-detail') return detail;
      const documentId = params.get('documentId');
      if (!documentId) throw new BadRequestException('documentId is required');
      return this.reviews.document(
        applicationId,
        documentId,
        request.adminActor.actorId,
      );
    }
    if (
      operation === 'dispatcher-review-detail' ||
      operation === 'dispatcher-review-document'
    ) {
      const revisionId = params.get('revisionId');
      if (!revisionId) throw new BadRequestException('revisionId is required');
      const detail = await this.people.reviewDetail(revisionId);
      this.assertVendorScope(
        request.adminActor,
        String(
          (detail as unknown as { dispatcher: { tenantId?: string } })
            .dispatcher.tenantId ?? '',
        ),
      );
      if (operation === 'dispatcher-review-detail') return detail;
      const documentId = params.get('documentId');
      if (!documentId) throw new BadRequestException('documentId is required');
      return this.people.reviewDocument(
        revisionId,
        documentId,
        request.adminActor.actorId,
      );
    }
    if (operation === 'provisioning-list')
      return this.service.provisioningList(request.adminActor.vendorIds);
    if (operation === 'rider-provisioning-list')
      return this.riderProvisioning.list(request.adminActor.vendorIds);
    if (operation === 'performance-read')
      return this.service.performance(
        Number(params.get('days') ?? 30),
        request.adminActor.vendorIds,
      );
    if (operation === 'correlation-search')
      return this.service.correlationSearch(
        params.get('q') ?? '',
        request.adminActor.vendorIds,
      );
    if (operation === 'operational-health-read')
      return this.service.operationalHealth(request.adminActor.vendorIds);
    if (operation === 'fee-policies-list')
      return this.service.feePolicies(request.adminActor.vendorIds);
    if (operation === 'fee-report') {
      const vendorId = params.get('vendorId') ?? undefined;
      if (vendorId) this.assertVendorScope(request.adminActor, vendorId);
      return this.service.feeReport(vendorId);
    }
    if (
      [
        'external-orders-list',
        'external-batches-list',
        'external-settlement-list',
        'vendor-dispatchers-list',
      ].includes(operation)
    ) {
      const vendorId = params.get('vendorId') ?? undefined;
      if (vendorId) this.assertVendorScope(request.adminActor, vendorId);
      if (operation === 'external-orders-list')
        return this.externalOrders.listOrders(
          params,
          request.adminActor.vendorIds,
        );
      if (operation === 'external-batches-list')
        return this.externalOrders.listBatches(
          params,
          request.adminActor.vendorIds,
        );
      if (operation === 'external-settlement-list')
        return this.externalOrders.listSettlements(
          params,
          request.adminActor.vendorIds,
        );
      if (!vendorId) throw new BadRequestException('vendorId is required');
      return this.externalOrders.listDispatchers(params);
    }
    if (
      [
        'operations-read',
        'finance-read',
        'exceptions-read',
        'audit-read',
        'reviews-read',
        'dispatchers-read',
      ].includes(operation)
    )
      return this.service.workbench(
        operation.replace('-read', '') as never,
        request.adminActor.vendorIds,
      );
    throw new NotFoundException('Admin operation not found');
  }
  @Post('operations/:operation') async mutate(
    @Req() request: AdminRequest,
    @Param('operation') operation: string,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-request-id') requestId?: string,
  ) {
    this.authorize(request.adminActor, operation, 'POST');
    if (!idempotencyKey?.trim())
      throw new BadRequestException('Idempotency-Key is required');
    if (!requestId || requestId !== request.adminActor.requestId)
      throw new BadRequestException('Correlated request ID is required');
    const vendorId = String(body.vendorId ?? '');
    if (vendorId) this.assertVendorScope(request.adminActor, vendorId);
    const reason = String(body.reason ?? '');
    if (!reason.trim()) throw new BadRequestException('Reason is required');
    if (operation === 'vendor-application-review') {
      const detail = await this.reviews.detail(
        String(body.applicationId ?? ''),
      );
      this.assertVendorScope(request.adminActor, detail.tenantId);
    }
    if (operation === 'dispatcher-review') {
      const detail = await this.people.reviewDetail(
        String(body.revisionId ?? ''),
      );
      this.assertVendorScope(
        request.adminActor,
        String(
          (detail as unknown as { dispatcher: { tenantId?: string } })
            .dispatcher.tenantId ?? '',
        ),
      );
    }
    if (operation === 'external-settlement-retry') {
      const tenantId = await this.externalOrders.settlementTenant(
        String(body.settlementId ?? body.id ?? ''),
      );
      this.assertVendorScope(request.adminActor, tenantId);
    }
    if (operation === 'rider-provisioning-retry') {
      const tenantId = await this.people.dispatcherTenant(
        String(body.dispatcherId ?? ''),
      );
      this.assertVendorScope(request.adminActor, tenantId);
    }
    const capability = operations.find(
      ([key, method]) => key === operation && method === 'POST',
    );
    const evidence =
      capability?.[3] === 'critical'
        ? assertCriticalEvidence(request.adminActor, operation, body)
        : undefined;
    // External-order mutations carry their own idempotency keys on the
    // batch/settlement rows so a replay after an unknown settlement
    // outcome reconciles the same settlement instead of returning a
    // stored PENDING response.
    if (operation === 'external-orders-generate')
      return this.externalOrders.generate(
        request.adminActor.actorId,
        idempotencyKey,
        body,
        request.adminActor.requestId,
      );
    if (operation === 'external-settlement-create')
      return this.externalOrders.createSettlement(
        request.adminActor.actorId,
        idempotencyKey,
        body,
        request.adminActor.requestId,
        evidence,
      );
    if (operation === 'external-settlement-retry')
      return this.externalOrders.retrySettlement(
        request.adminActor.actorId,
        String(body.settlementId ?? body.id ?? ''),
        request.adminActor.requestId,
        evidence,
      );
    return this.service.idempotentMutation(
      request.adminActor.actorId,
      operation,
      idempotencyKey,
      body,
      async () => {
        if (operation === 'vendor-application-review')
          return this.reviews.decide(
            String(body.applicationId ?? ''),
            request.adminActor.actorId,
            idempotencyKey,
            {
              decision: body.decision as 'APPROVE' | 'REJECT',
              reason,
              correctionFields: Array.isArray(body.correctionFields)
                ? body.correctionFields.map(String)
                : undefined,
            },
            request.adminActor.requestId,
          );
        if (operation === 'dispatcher-review')
          return this.people.review(
            String(body.revisionId ?? ''),
            request.adminActor.actorId,
            idempotencyKey,
            {
              decision: body.decision as 'APPROVE' | 'REJECT',
              reason,
              correctionFields: Array.isArray(body.correctionFields)
                ? body.correctionFields.map(String)
                : undefined,
            },
            request.adminActor.requestId,
          );
        if (operation === 'rider-provisioning-retry')
          return this.riderProvisioning.retry(String(body.dispatcherId ?? ''));
        if (operation === 'vendor-suspend')
          return this.service.setStatus(
            vendorId,
            request.adminActor.actorId,
            'SUSPENDED',
            reason,
          );
        if (operation === 'vendor-reactivate')
          return this.service.setStatus(
            vendorId,
            request.adminActor.actorId,
            'APPROVED',
            reason,
          );
        if (operation === 'vendor-dispatch-freeze')
          return this.service.setDispatchFreeze(
            vendorId,
            request.adminActor.actorId,
            true,
            reason,
          );
        if (operation === 'vendor-dispatch-unfreeze')
          return this.service.setDispatchFreeze(
            vendorId,
            request.adminActor.actorId,
            false,
            reason,
          );
        if (operation === 'sessions-revoke')
          return this.service.revokeSessions(
            vendorId,
            request.adminActor.actorId,
            reason,
          );
        if (operation === 'provisioning-retry')
          return this.service.provisioningRetry(vendorId);
        if (operation === 'exception-resolve')
          return this.service.resolveException(
            String(body.caseId ?? ''),
            request.adminActor.actorId,
            reason,
            request.adminActor.requestId,
          );
        if (operation === 'delivery-replay')
          return this.service.replayDelivery(
            String(body.eventId ?? ''),
            request.adminActor.actorId,
            reason,
            request.adminActor.requestId,
          );
        if (operation === 'fee-policy-create')
          return this.service.feePolicyCreate(
            request.adminActor.actorId,
            body as never,
          );
        if (operation === 'fee-policy-simulate')
          return this.service.feePolicySimulate(body as never);
        if (operation === 'fee-policy-activate')
          return this.service.feePolicyActivate(
            request.adminActor.actorId,
            String(body.policyId ?? ''),
            body as never,
          );
        if (operation === 'fee-policy-retire')
          return this.service.feePolicyRetire(
            request.adminActor.actorId,
            String(body.policyId ?? ''),
            body as never,
          );
        if (operation === 'fee-assessment-adjust')
          return this.service.feeAssessmentAdjust(
            request.adminActor.actorId,
            String(body.assessmentId ?? ''),
            body as never,
          );
        throw new NotFoundException('Admin operation not found');
      },
    );
  }
  private authorize(
    actor: AdminActor,
    operation: string,
    method: 'GET' | 'POST',
  ) {
    const capability = operations.find(
      ([key, candidate]) => key === operation && candidate === method,
    );
    if (!capability) throw new NotFoundException('Admin operation not found');
    if (
      actor.actorId !== 'system' &&
      !actor.permissions.includes(capability[2])
    )
      throw new ForbiddenException(`${capability[2]} permission required`);
  }
  private assertVendorScope(actor: AdminActor, vendorId: string) {
    if (actor.vendorIds?.length && !actor.vendorIds.includes(vendorId))
      throw new ForbiddenException(
        'Vendor scope does not permit this resource',
      );
  }
}
