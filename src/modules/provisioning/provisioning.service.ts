import { HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../core/database/prisma.service.js';
import { PaymentService } from '../../integrations/payment/payment.service.js';
import { DocumentStorageService } from '../../integrations/storage/document-storage.service.js';

export function normalizeE164Phone(
  raw?: string | null,
  fallback?: string | null,
): string {
  const sanitize = (val?: string | null): string | null => {
    if (!val || typeof val !== 'string') return null;
    let digits = val.trim().replace(/[^\d+]/g, '');
    if (digits.startsWith('+')) digits = digits.slice(1);
    if (!digits) return null;
    if (
      digits.startsWith('234') &&
      digits.length >= 12 &&
      digits.length <= 14
    ) {
      return `+${digits}`;
    }
    if (digits.startsWith('0') && digits.length === 11) {
      return `+234${digits.slice(1)}`;
    }
    if (digits.length === 10 && /^[789]/.test(digits)) {
      return `+234${digits}`;
    }
    if (/^[1-9]\d{7,14}$/.test(digits)) {
      return `+${digits}`;
    }
    return null;
  };

  const primary = sanitize(raw);
  if (primary && /^\+?[1-9]\d{7,14}$/.test(primary)) return primary;

  const secondary = sanitize(fallback);
  if (secondary && /^\+?[1-9]\d{7,14}$/.test(secondary)) return secondary;

  return '+2348000000000';
}

export function normalizePaymentDateOfBirth(
  value?: string | null,
): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T00:00:00.000Z`)
    : new Date(trimmed);
  return Number.isNaN(parsed.valueOf())
    ? undefined
    : parsed.toISOString().slice(0, 10);
}

@Injectable()
export class ProvisioningService {
  constructor(
    private readonly db: PrismaService,
    private readonly payment: PaymentService,
    private readonly storage: DocumentStorageService,
  ) {}

  list(scopedVendorIds?: string[]) {
    return this.db.vendorProvisioningSaga.findMany({
      where: scopedVendorIds?.length
        ? { tenantId: { in: scopedVendorIds } }
        : {},
      include: {
        vendor: { select: { id: true, businessName: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async detail(vendorId: string) {
    const saga = await this.db.vendorProvisioningSaga.findFirst({
      where: { tenantId: vendorId },
      orderBy: { createdAt: 'desc' },
      include: { vendor: true },
    });
    if (!saga) throw new NotFoundException('Provisioning saga not found');
    return saga;
  }

  async retry(vendorId: string) {
    const saga = await this.db.vendorProvisioningSaga.findFirst({
      where: {
        tenantId: vendorId,
        status: { in: ['FAILED_RETRYABLE', 'RECONCILING', 'MANUAL_REVIEW'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!saga)
      throw new NotFoundException('Retryable provisioning saga not found');
    await this.db.vendorProvisioningSaga.update({
      where: { id: saga.id },
      data: {
        status: 'PENDING',
        attempts: 0,
        leaseExpiresAt: null,
        nextAttemptAt: new Date(),
        lastErrorCode: null,
      },
    });
    await this.db.vendor.update({
      where: { id: vendorId },
      data: { paymentProvisioning: 'PENDING' },
    });
    return this.process(saga.id);
  }

  async process(id: string) {
    const requestId = randomUUID();
    const claimed = await this.db.vendorProvisioningSaga.updateMany({
      where: {
        id,
        status: { in: ['PENDING', 'FAILED_RETRYABLE', 'MANUAL_REVIEW'] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }],
      },
      data: {
        status: 'PAYMENT_USER_CREATING',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attempts: { increment: 1 },
        lastRequestId: requestId,
      },
    });
    if (claimed.count !== 1)
      return this.db.vendorProvisioningSaga.findUnique({ where: { id } });
    const saga = await this.db.vendorProvisioningSaga.findUniqueOrThrow({
      where: { id },
      include: { vendor: true },
    });
    try {
      const snapshot = saga.approvedKycSnapshot as {
        fullName?: string;
        phone?: string;
        address?: string;
        dateOfBirth?: string;
        encryptedNin?: string;
        documents?: Array<{
          type: 'proof_of_nin' | 'proof_of_address';
          objectKey: string;
          contentType: string;
          contentLength: number;
          checksumSha256: string;
        }>;
      };
      const phone = normalizeE164Phone(snapshot.phone, saga.vendor.phone);
      if (!saga.vendor.businessName?.trim() && !snapshot.fullName?.trim())
        throw new Error(
          'Approved Payment KYC snapshot is missing a business name',
        );
      if (!phone || phone === '+2348000000000')
        throw new Error(
          'Approved Payment KYC snapshot is missing a phone number',
        );
      const resolvedAddress =
        snapshot.address && snapshot.address.trim().length >= 5
          ? snapshot.address.trim().slice(0, 500)
          : undefined;
      let wallet: {
        user_id: string;
        wallet_id: string;
        settlement_wallet_id?: string | null;
      };
      try {
        // A previous attempt can have committed in Payment while Vendor lost
        // the response. Reconcile first so approval retries never create a
        // duplicate identity or get trapped behind an old idempotency record.
        wallet = await this.payment.getWalletByExternalId(saga.tenantId);
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() !== 404)
          throw error;

        // 9PSB static VA only needs account name. Pepsa opens at Tier 1 with
        // name + phone; NIN/docs stay on Vendor as Pepsa reference and are not
        // required for wallet/SVA create.
        // The virtual account belongs to the vendor business. The approved
        // owner's identity is retained for KYC, but must never become the
        // customer-facing account name.
        const businessName = (saga.vendor.businessName || '').trim();
        const ownerName = (snapshot.fullName || '').trim();
        // Company/corporate: business name only.
        // Individual: "{owner name}/{business name}".
        const accountFullName = (
          saga.vendor.type === 'COMPANY'
            ? businessName
            : [ownerName, businessName].filter(Boolean).join('/')
        ).slice(0, 150);
        if (!accountFullName) {
          throw new Error(
            'Approved Payment KYC snapshot is missing a business name',
          );
        }
        await this.db.vendorProvisioningSaga.update({
          where: { id },
          data: { status: 'PAYMENT_USER_CREATING' },
        });
        try {
          wallet = await this.payment.createWallet(
            {
              external_user_id: saga.tenantId,
              // Payment treats all logistics partners as vendor wallets.
              user_type: 'vendor',
              kyc: {
                full_name: accountFullName,
                phone_number: phone,
                ...(resolvedAddress ? { address: resolvedAddress } : {}),
              },
            },
            `vendor-wallet:v2:${saga.tenantId}:${saga.applicationId}:${saga.attempts}`,
          );
        } catch (createError) {
          // An ambiguous create response or a concurrent retry may still have
          // committed. Only adopt the identity scoped to this exact tenant.
          if (
            !(createError instanceof HttpException) ||
            createError.getStatus() !== 409
          )
            throw createError;
          try {
            wallet = await this.payment.getWalletByExternalId(saga.tenantId);
          } catch {
            throw createError;
          }
        }
      }
      return await this.db.$transaction(async (tx) => {
        await tx.vendor.update({
          where: { id: saga.tenantId },
          data: {
            status: 'APPROVED',
            externalCheckoutUserId: wallet.user_id,
            paymentWalletId: wallet.wallet_id,
            paymentSettlementId: wallet.settlement_wallet_id,
            paymentProvisioning: 'ACTIVE',
          },
        });
        return tx.vendorProvisioningSaga.update({
          where: { id },
          data: {
            status: 'ACTIVE',
            leaseExpiresAt: null,
            nextAttemptAt: null,
            completedAt: new Date(),
          },
        });
      });
    } catch (error) {
      const identityConflict =
        error instanceof HttpException && error.getStatus() === 409;
      const nextAttemptAt = new Date(
        Date.now() + Math.min(300_000, 5_000 * 2 ** saga.attempts),
      );
      const code =
        error instanceof HttpException
          ? `${error.getStatus()}:${typeof error.getResponse() === 'string' ? error.getResponse() : JSON.stringify(error.getResponse()).slice(0, 300)}`
          : error instanceof Error
            ? `${error.name}: ${error.message}`.slice(0, 300)
            : 'PAYMENT_PROVISIONING_FAILED';
      await this.db.$transaction([
        this.db.vendor.update({
          where: { id: saga.tenantId },
          data: { paymentProvisioning: 'FAILED_RETRYABLE' },
        }),
        this.db.vendorProvisioningSaga.update({
          where: { id },
          data: {
            status:
              identityConflict || saga.attempts >= 4
                ? 'MANUAL_REVIEW'
                : 'FAILED_RETRYABLE',
            leaseExpiresAt: null,
            nextAttemptAt:
              identityConflict || saga.attempts >= 4 ? null : nextAttemptAt,
            lastErrorCode: code.slice(0, 300),
          },
        }),
      ]);
      return this.db.vendorProvisioningSaga.findUnique({ where: { id } });
    }
  }
}
