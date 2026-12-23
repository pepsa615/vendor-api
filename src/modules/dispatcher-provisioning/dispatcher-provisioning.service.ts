import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../core/database/prisma.service.js';
import {
  RiderBackendService,
  type RiderWalletProvisioning,
} from '../../integrations/rider/rider-backend.service.js';

/** Saga attempts spent waiting on the wallet before governed manual review. */
export const MAX_WALLET_WAIT_ATTEMPTS = 20;

export interface WalletProvisioningOutcome {
  sagaStatus: 'ACTIVE' | 'FAILED_RETRYABLE' | 'MANUAL_REVIEW';
  dispatcherStatus: 'ACTIVE' | 'PENDING' | 'MANUAL_REVIEW';
  errorCode: string | null;
  completed: boolean;
}

/**
 * A dispatcher is only ACTIVE once the rider's Pepsa Pay wallet is ACTIVE.
 * Rider creation alone previously masked missing/parked wallet jobs behind
 * an ACTIVE provisioning status. Non-active wallet states keep the saga
 * retryable (re-processing replays rider provisioning, which heals the
 * wallet job) and the dispatcher truthfully PENDING, until the wait cap
 * or a wallet MANUAL_REVIEW makes it a governed manual case.
 */
export function walletProvisioningOutcome(
  wallet: RiderWalletProvisioning | undefined,
  sagaAttempts: number,
): WalletProvisioningOutcome {
  const status = wallet?.status ?? 'PENDING';
  if (status === 'ACTIVE') {
    return {
      sagaStatus: 'ACTIVE',
      dispatcherStatus: 'ACTIVE',
      errorCode: null,
      completed: true,
    };
  }
  if (status === 'MANUAL_REVIEW') {
    return {
      sagaStatus: 'MANUAL_REVIEW',
      dispatcherStatus: 'MANUAL_REVIEW',
      errorCode: wallet?.lastErrorCode ?? 'WALLET_MANUAL_REVIEW',
      completed: false,
    };
  }
  if (sagaAttempts >= MAX_WALLET_WAIT_ATTEMPTS) {
    return {
      sagaStatus: 'MANUAL_REVIEW',
      dispatcherStatus: 'MANUAL_REVIEW',
      errorCode: `WALLET_PROVISIONING_STUCK:${status}`,
      completed: false,
    };
  }
  return {
    sagaStatus: 'FAILED_RETRYABLE',
    dispatcherStatus: 'PENDING',
    errorCode: wallet?.lastErrorCode ?? `WALLET_${status}`,
    completed: false,
  };
}

@Injectable()
export class DispatcherProvisioningService {
  constructor(
    private readonly db: PrismaService,
    private readonly riders: RiderBackendService,
  ) {}

  list(scopedVendorIds?: string[]) {
    return this.db.dispatcherProvisioningSaga.findMany({
      where: scopedVendorIds?.length
        ? { dispatcher: { tenantId: { in: scopedVendorIds } } }
        : {},
      include: {
        dispatcher: {
          select: {
            id: true,
            tenantId: true,
            riderUserId: true,
            riderProvisioningStatus: true,
            riderProvisioningErrorCode: true,
            riderAccountStatus: true,
            riderLastSyncedAt: true,
            latestRevision: {
              select: { firstName: true, lastName: true, phone: true },
            },
            vendor: { select: { businessName: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async retry(dispatcherId: string) {
    const saga = await this.db.dispatcherProvisioningSaga.findFirst({
      where: {
        dispatcherId,
        status: { in: ['FAILED_RETRYABLE', 'MANUAL_REVIEW'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!saga)
      throw new NotFoundException(
        'Retryable rider provisioning saga not found',
      );
    await this.db.$transaction([
      this.db.dispatcherProvisioningSaga.update({
        where: { id: saga.id },
        data: {
          status: 'PENDING',
          attempts: 0,
          nextAttemptAt: new Date(),
          leaseExpiresAt: null,
          lastErrorCode: null,
        },
      }),
      this.db.dispatcher.update({
        where: { id: dispatcherId },
        data: {
          riderProvisioningStatus: 'PENDING',
          riderProvisioningErrorCode: null,
        },
      }),
    ]);
    return this.process(saga.id);
  }

  async syncAccountStatus(dispatcherId: string) {
    const state = await this.riders.provisioningState(dispatcherId);
    const outcome = walletProvisioningOutcome(state.wallet, 0);
    const current = await this.db.dispatcher.findUnique({
      where: { id: dispatcherId },
      select: { riderProvisioningStatus: true, riderProvisionedAt: true },
    });
    await this.db.dispatcher.update({
      where: { id: dispatcherId },
      data: {
        riderUserId: state.riderId,
        riderProvisioningStatus: outcome.dispatcherStatus,
        riderProvisioningErrorCode: outcome.errorCode,
        riderAccountStatus: state.provisioningStatus,
        riderLastSyncedAt: new Date(),
        ...(outcome.completed && !current?.riderProvisionedAt
          ? { riderProvisionedAt: new Date() }
          : {}),
      },
    });
    // Heal legacy rows: a saga marked ACTIVE on rider creation alone, or
    // a non-active saga whose wallet has since been provisioned (e.g. by
    // the rider-backend backfill), must reflect the wallet truth so the
    // worker retries it or closes it instead of masking it forever.
    const saga = await this.db.dispatcherProvisioningSaga.findFirst({
      where: { dispatcherId },
      orderBy: { createdAt: 'desc' },
    });
    if (saga && saga.status !== outcome.sagaStatus) {
      const healable =
        outcome.completed ||
        saga.status === 'ACTIVE' ||
        outcome.sagaStatus === 'MANUAL_REVIEW';
      if (healable) {
        await this.db.dispatcherProvisioningSaga.update({
          where: { id: saga.id },
          data: {
            status: outcome.sagaStatus,
            completedAt: outcome.completed ? new Date() : null,
            leaseExpiresAt: null,
            nextAttemptAt: outcome.completed ? null : new Date(),
            lastErrorCode: outcome.errorCode,
          },
        });
      }
    }
    return state;
  }

  async process(id: string) {
    const requestId = randomUUID();
    const claimed = await this.db.dispatcherProvisioningSaga.updateMany({
      where: {
        id,
        status: { in: ['PENDING', 'FAILED_RETRYABLE'] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }],
      },
      data: {
        status: 'IN_PROGRESS',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attempts: { increment: 1 },
        lastRequestId: requestId,
      },
    });
    if (claimed.count !== 1)
      return this.db.dispatcherProvisioningSaga.findUnique({ where: { id } });
    const saga = await this.db.dispatcherProvisioningSaga.findUniqueOrThrow({
      where: { id },
      include: { dispatcher: { include: { vendor: true } } },
    });
    const revision = await this.db.dispatcherRevision.findUniqueOrThrow({
      where: { id: saga.revisionId },
    });
    try {
      const result = await this.riders.provision(
        {
          vendorId: saga.dispatcher.tenantId,
          vendorName: saga.dispatcher.vendor.businessName,
          dispatcherId: saga.dispatcherId,
          approvedRevisionId: saga.revisionId,
          firstName: revision.firstName,
          lastName: revision.lastName,
          phone: revision.phone,
          email: revision.email,
          dateOfBirth: revision.dateOfBirth.toISOString().slice(0, 10),
          gender: revision.gender,
          homeAddress: revision.homeAddress,
          state: revision.state,
          city: revision.city,
          vehicleType: revision.vehicleType as never,
          sourceUpdatedAt: revision.updatedAt.toISOString(),
          idType: revision.identityType,
          idExpire: revision.identityExpiry?.toISOString().slice(0, 10),
          vehicleModel: revision.vehicleBrand ?? undefined,
          plateNo: revision.plateNumber ?? undefined,
          ownersName: `${revision.firstName} ${revision.lastName}`.trim(),
          licenceExpireDate:
            revision.identityExpiry?.toISOString().slice(0, 10) ??
            revision.vehicleRegistrationDate?.toISOString().slice(0, 10),
          revenueSharePct: Number(revision.revenueSharePct),
          nokName: revision.guarantorName,
          nokRelationship: 'Guarantor',
          nokPhone: revision.guarantorPhone,
          nokAddress: revision.guarantorAddress,
        },
        `dispatcher-rider:${saga.dispatcherId}:${saga.revisionId}`,
        requestId,
      );
      // Older rider-backend builds do not return wallet state on
      // provision; fall back to the state endpoint rather than assuming
      // the Pepsa Pay account exists.
      let wallet = result.wallet;
      if (!wallet) {
        wallet = await this.riders
          .provisioningState(saga.dispatcherId)
          .then((state) => state.wallet)
          .catch(() => undefined);
      }
      const outcome = walletProvisioningOutcome(wallet, saga.attempts);
      return this.db.$transaction(async (tx) => {
        await tx.dispatcher.update({
          where: { id: saga.dispatcherId },
          data: {
            riderUserId: result.riderId,
            riderProvisioningStatus: outcome.dispatcherStatus,
            ...(outcome.completed ? { riderProvisionedAt: new Date() } : {}),
            riderLastSyncedAt: new Date(),
            riderProvisioningErrorCode: outcome.errorCode,
            riderAccountStatus: result.status,
          },
        });
        return tx.dispatcherProvisioningSaga.update({
          where: { id },
          data: {
            status: outcome.sagaStatus,
            completedAt: outcome.completed ? new Date() : null,
            leaseExpiresAt: null,
            nextAttemptAt: outcome.completed
              ? null
              : new Date(
                  Date.now() +
                    Math.min(300_000, 30_000 * 2 ** Math.min(saga.attempts, 4)),
                ),
            lastErrorCode: outcome.errorCode,
          },
        });
      });
    } catch (error) {
      const details = error as Error & { retryable?: boolean; status?: number };
      const terminal =
        details.retryable === false ||
        (details.status !== undefined &&
          details.status >= 400 &&
          details.status < 500 &&
          details.status !== 429);
      const attempts = saga.attempts;
      const manual = terminal || attempts >= 5;
      const code = (details.message || 'RIDER_PROVISIONING_FAILED').slice(
        0,
        200,
      );
      await this.db.$transaction([
        this.db.dispatcherProvisioningSaga.update({
          where: { id },
          data: {
            status: manual ? 'MANUAL_REVIEW' : 'FAILED_RETRYABLE',
            leaseExpiresAt: null,
            nextAttemptAt: manual
              ? null
              : new Date(Date.now() + Math.min(300_000, 5_000 * 2 ** attempts)),
            lastErrorCode: code,
          },
        }),
        this.db.dispatcher.update({
          where: { id: saga.dispatcherId },
          data: {
            riderProvisioningStatus: manual
              ? 'MANUAL_REVIEW'
              : 'FAILED_RETRYABLE',
            riderProvisioningErrorCode: code,
          },
        }),
      ]);
      return this.db.dispatcherProvisioningSaga.findUnique({ where: { id } });
    }
  }
}
