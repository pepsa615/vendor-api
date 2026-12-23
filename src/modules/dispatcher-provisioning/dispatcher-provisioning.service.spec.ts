import { describe, expect, it, vi } from 'vitest';

// The service only uses PrismaService as a type; mock it so this suite
// does not need a generated Prisma client or a database.
vi.mock('../../core/database/prisma.service.js', () => ({
  PrismaService: class {},
}));

import {
  DispatcherProvisioningService,
  MAX_WALLET_WAIT_ATTEMPTS,
  walletProvisioningOutcome,
} from './dispatcher-provisioning.service.js';

const wallet = (status: string, lastErrorCode: string | null = null) => ({
  status,
  walletId: status === 'ACTIVE' ? 'wallet-1' : null,
  accountNumber: status === 'ACTIVE' ? '9000000001' : null,
  lastErrorCode,
});

describe('walletProvisioningOutcome', () => {
  it('only completes when the Pepsa Pay wallet is ACTIVE', () => {
    expect(walletProvisioningOutcome(wallet('ACTIVE'), 1)).toMatchObject({
      sagaStatus: 'ACTIVE',
      dispatcherStatus: 'ACTIVE',
      completed: true,
      errorCode: null,
    });
    for (const status of [
      'PENDING',
      'PROCESSING',
      'UNKNOWN',
      'RETRYABLE_FAILED',
    ]) {
      expect(walletProvisioningOutcome(wallet(status), 1)).toMatchObject({
        sagaStatus: 'FAILED_RETRYABLE',
        dispatcherStatus: 'PENDING',
        completed: false,
      });
    }
    expect(walletProvisioningOutcome(undefined, 1).completed).toBe(false);
  });

  it('surfaces wallet manual review and caps the wait', () => {
    expect(
      walletProvisioningOutcome(wallet('MANUAL_REVIEW', 'KYC_REJECTED'), 1),
    ).toMatchObject({
      sagaStatus: 'MANUAL_REVIEW',
      dispatcherStatus: 'MANUAL_REVIEW',
      errorCode: 'KYC_REJECTED',
    });
    expect(
      walletProvisioningOutcome(wallet('UNKNOWN'), MAX_WALLET_WAIT_ATTEMPTS),
    ).toMatchObject({
      sagaStatus: 'MANUAL_REVIEW',
      errorCode: 'WALLET_PROVISIONING_STUCK:UNKNOWN',
    });
  });
});

function processHarness(walletStatus: string) {
  const dispatcherUpdates: Record<string, unknown>[] = [];
  const sagaUpdates: Record<string, unknown>[] = [];
  const saga = {
    id: 'saga-1',
    dispatcherId: 'dispatcher-1',
    revisionId: 'revision-1',
    attempts: 1,
    dispatcher: {
      tenantId: 'vendor-1',
      vendor: { businessName: 'Kano Logistics' },
    },
  };
  const db = {
    dispatcherProvisioningSaga: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue(saga),
      findUnique: vi.fn().mockResolvedValue(saga),
    },
    dispatcherRevision: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        firstName: 'Ada',
        lastName: 'Okafor',
        phone: '+2348012345678',
        email: 'ada@example.com',
        dateOfBirth: new Date('1994-06-12'),
        gender: 'FEMALE',
        homeAddress: '12 Main Street',
        state: 'Lagos',
        city: 'Ikeja',
        vehicleType: 'MOTORCYCLE',
        updatedAt: new Date(),
        identityType: null,
        identityExpiry: null,
        vehicleBrand: null,
        plateNumber: null,
        revenueSharePct: 80,
        guarantorName: 'Guarantor',
        guarantorPhone: '+2348098765432',
        guarantorAddress: '1 Guarantor Street',
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        dispatcher: {
          update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            dispatcherUpdates.push(data);
            return data;
          }),
        },
        dispatcherProvisioningSaga: {
          update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            sagaUpdates.push(data);
            return { ...saga, ...data };
          }),
        },
      }),
    ),
  };
  const riders = {
    provision: vi.fn().mockResolvedValue({
      riderId: 'rider-1',
      externalDispatcherId: 'dispatcher-1',
      status: 'PENDING_ACTIVATION',
      created: true,
      activationDeliveryStatus: 'SENT',
      wallet: wallet(walletStatus),
      createdAt: null,
      updatedAt: null,
    }),
    provisioningState: vi.fn(),
  };
  const service = new DispatcherProvisioningService(
    db as never,
    riders as never,
  );
  return { service, dispatcherUpdates, sagaUpdates };
}

describe('DispatcherProvisioningService.process wallet truthfulness', () => {
  it('does not mark dispatcher or saga ACTIVE while the wallet is pending', async () => {
    const { service, dispatcherUpdates, sagaUpdates } =
      processHarness('PENDING');
    await service.process('saga-1');
    expect(dispatcherUpdates[0]).toMatchObject({
      riderProvisioningStatus: 'PENDING',
      riderProvisioningErrorCode: 'WALLET_PENDING',
    });
    expect(dispatcherUpdates[0]).not.toHaveProperty('riderProvisionedAt');
    expect(sagaUpdates[0]).toMatchObject({
      status: 'FAILED_RETRYABLE',
      completedAt: null,
    });
    expect(sagaUpdates[0]?.nextAttemptAt).toBeInstanceOf(Date);
  });

  it('marks ACTIVE only when the wallet is ACTIVE', async () => {
    const { service, dispatcherUpdates, sagaUpdates } =
      processHarness('ACTIVE');
    await service.process('saga-1');
    expect(dispatcherUpdates[0]).toMatchObject({
      riderProvisioningStatus: 'ACTIVE',
      riderProvisioningErrorCode: null,
    });
    expect(sagaUpdates[0]).toMatchObject({
      status: 'ACTIVE',
      nextAttemptAt: null,
      lastErrorCode: null,
    });
  });

  it('surfaces a parked wallet as MANUAL_REVIEW', async () => {
    const { service, dispatcherUpdates, sagaUpdates } =
      processHarness('MANUAL_REVIEW');
    await service.process('saga-1');
    expect(dispatcherUpdates[0]).toMatchObject({
      riderProvisioningStatus: 'MANUAL_REVIEW',
    });
    expect(sagaUpdates[0]).toMatchObject({ status: 'MANUAL_REVIEW' });
  });
});

describe('DispatcherProvisioningService.syncAccountStatus', () => {
  function syncHarness(walletStatus: string, sagaStatus: string) {
    const dispatcherUpdates: Record<string, unknown>[] = [];
    const sagaUpdates: Record<string, unknown>[] = [];
    const db = {
      dispatcher: {
        findUnique: vi.fn().mockResolvedValue({
          riderProvisioningStatus: 'ACTIVE',
          riderProvisionedAt: new Date(),
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          dispatcherUpdates.push(data);
          return data;
        }),
      },
      dispatcherProvisioningSaga: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'saga-1',
          status: sagaStatus,
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          sagaUpdates.push(data);
          return data;
        }),
      },
    };
    const riders = {
      provisioningState: vi.fn().mockResolvedValue({
        riderId: 'rider-1',
        externalDispatcherId: 'dispatcher-1',
        provisioningStatus: 'PENDING_ACTIVATION',
        onboardingStatus: 'uncompleted',
        activity: 'offline',
        wallet: wallet(walletStatus),
        updatedAt: null,
      }),
    };
    return {
      service: new DispatcherProvisioningService(db as never, riders as never),
      dispatcherUpdates,
      sagaUpdates,
    };
  }

  it('heals a legacy ACTIVE saga whose wallet never provisioned', async () => {
    const { service, dispatcherUpdates, sagaUpdates } = syncHarness(
      'UNKNOWN',
      'ACTIVE',
    );
    await service.syncAccountStatus('dispatcher-1');
    expect(dispatcherUpdates[0]).toMatchObject({
      riderProvisioningStatus: 'PENDING',
      riderProvisioningErrorCode: 'WALLET_UNKNOWN',
    });
    expect(sagaUpdates[0]).toMatchObject({
      status: 'FAILED_RETRYABLE',
      completedAt: null,
    });
  });

  it('closes the saga when the wallet has since become ACTIVE', async () => {
    const { service, dispatcherUpdates, sagaUpdates } = syncHarness(
      'ACTIVE',
      'MANUAL_REVIEW',
    );
    await service.syncAccountStatus('dispatcher-1');
    expect(dispatcherUpdates[0]).toMatchObject({
      riderProvisioningStatus: 'ACTIVE',
      riderProvisioningErrorCode: null,
    });
    expect(sagaUpdates[0]).toMatchObject({
      status: 'ACTIVE',
      nextAttemptAt: null,
    });
  });
});
