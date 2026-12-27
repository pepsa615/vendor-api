import {
  BadGatewayException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { ApiError } from '../../common/errors/api-error.js';

/**
 * The provider may have completed the operation but we never saw the
 * result (timeout / network / provider 5xx). Callers must NOT tell the
 * user it failed or retry under a new idempotency key — reconcile with
 * the same key instead.
 */
export class PaymentOutcomeUnknownError extends ApiError {
  constructor(
    message = 'We are still confirming this transaction with the payment provider. Do not retry yet.',
  ) {
    super('TRANSFER_OUTCOME_UNKNOWN', message, 502);
  }
}

export function isPaymentOutcomeUnknown(error: unknown): boolean {
  return error instanceof PaymentOutcomeUnknownError;
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(private readonly config: ConfigService) {}

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts?: {
      baseUrl?: string;
      apiKey?: string;
      timeoutMs?: number;
      unknownOnNetwork?: boolean;
    },
  ): Promise<T> {
    const base = opts?.baseUrl ?? this.config.get<string>('PEPSA_PAYMENT_URL');
    const key =
      opts?.apiKey ?? this.config.get<string>('PEPSA_PAYMENT_API_KEY');
    if (!base || !key)
      throw new ServiceUnavailableException('Payment service is unavailable');
    try {
      const response = await fetch(
        new URL(path.replace(/^\//, ''), `${base.replace(/\/$/, '')}/`),
        {
          ...init,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-api-key': key,
            ...init.headers,
          },
          signal: AbortSignal.timeout(
            opts?.timeoutMs ??
              Number(this.config.get('PEPSA_PAYMENT_TIMEOUT_MS') ?? 15000),
          ),
        },
      );
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const nested =
          body &&
          typeof body === 'object' &&
          'error' in body &&
          body.error &&
          typeof body.error === 'object'
            ? (body.error as {
                message?: unknown;
                code?: unknown;
                details?: unknown;
              })
            : null;
        const message =
          (typeof nested?.message === 'string' && nested.message.trim()) ||
          (body &&
          typeof body === 'object' &&
          typeof (body as { message?: unknown }).message === 'string'
            ? String((body as { message: string }).message)
            : '') ||
          'Payment request failed';
        throw new HttpException(
          {
            message,
            code: nested?.code,
            details: nested?.details ?? body,
          },
          response.status,
        );
      }
      return body as T;
    } catch (error) {
      if (
        error instanceof ServiceUnavailableException ||
        error instanceof HttpException
      )
        throw error;
      // Timeout / connection reset: the provider may have completed the
      // operation. For money movement this is an UNKNOWN outcome, never a
      // definitive failure.
      if (opts?.unknownOnNetwork) throw new PaymentOutcomeUnknownError();
      throw new BadGatewayException('Payment provider is unavailable');
    }
  }

  getWallet(userId: string) {
    return this.request<any>(`wallets/${userId}`);
  }
  getWalletByExternalId(externalUserId: string) {
    return this.request<any>(
      `wallets/external/${encodeURIComponent(externalUserId)}`,
    );
  }
  createWallet(input: unknown, key: string) {
    return this.request<any>('wallets', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(input),
    });
  }
  async importKycDocument(input: {
    sourceUrl: string;
    documentType: 'proof_of_nin' | 'proof_of_address';
    contentType: string;
    contentLength: number;
    checksumSha256: string;
  }): Promise<string> {
    const source = await fetch(input.sourceUrl, {
      signal: AbortSignal.timeout(
        Number(this.config.get('PEPSA_PAYMENT_TIMEOUT_MS') ?? 15000),
      ),
    });
    if (!source.ok) throw new BadGatewayException('KYC export failed');
    const bytes = new Uint8Array(await source.arrayBuffer());
    const checksum = createHash('sha256').update(bytes).digest('hex');
    if (
      bytes.byteLength !== input.contentLength ||
      checksum !== input.checksumSha256
    )
      throw new BadGatewayException('KYC export integrity check failed');
    const upload = await this.request<{
      document_id: string;
      upload_url: string;
      required_headers: Record<string, string>;
    }>('kyc/documents/upload-url', {
      method: 'POST',
      body: JSON.stringify({
        document_type: input.documentType,
        content_type: input.contentType,
        content_length: input.contentLength,
        checksum_sha256: input.checksumSha256,
      }),
    });
    const uploaded = await fetch(upload.upload_url, {
      method: 'PUT',
      headers: upload.required_headers,
      body: bytes,
      signal: AbortSignal.timeout(
        Number(this.config.get('PEPSA_PAYMENT_TIMEOUT_MS') ?? 15000),
      ),
    });
    if (!uploaded.ok) throw new BadGatewayException('KYC import failed');
    return upload.document_id;
  }
  settlementBalance(userId: string) {
    return this.request<any>(`settlement/${userId}/balance`);
  }
  /**
   * Settlement credit mints settled balance: same unknown-outcome
   * reconciliation as transfers (replay SAME idempotency key on
   * timeout/network/provider-5xx; only definitive 4xx is failure).
   */
  settlementCredit(input: unknown, key: string) {
    return this.requestReconciled<any>('settlement/credits', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(input),
    });
  }
  cashOut(input: unknown, key: string) {
    return this.request<any>('settlement/withdraw', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(input),
    });
  }
  banks() {
    return this.request<any[]>('transactions/banks');
  }
  accountEnquiry(input: unknown) {
    return this.request<any>('transactions/account-enquiry', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
  internalAccountEnquiry(input: unknown) {
    return this.request<any>('transactions/internal-account-enquiry', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
  /**
   * Money movement with unknown-outcome reconciliation. First attempt gets
   * a generous timeout (provider execute has taken >10s in production);
   * on timeout/network/provider-5xx we replay the SAME idempotency key —
   * Pepsa Pay returns the completed result — instead of reporting a false
   * failure that invites a second debit under a new key. Only a definitive
   * provider rejection (4xx) is returned as failure.
   */
  private async requestReconciled<T>(
    path: string,
    init: RequestInit,
  ): Promise<T> {
    const configured = Number(
      this.config.get('PEPSA_PAYMENT_TIMEOUT_MS') ?? 15000,
    );
    const firstTimeout = Math.max(configured, 30_000);
    const delays = [0, 1_000, 2_000, 4_000, 8_000];
    let lastUnknown: unknown;
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt])
        await new Promise((r) => setTimeout(r, delays[attempt]));
      try {
        return await this.request<T>(path, init, {
          timeoutMs: attempt === 0 ? firstTimeout : 15_000,
          unknownOnNetwork: true,
        });
      } catch (error) {
        const status =
          error instanceof HttpException ? error.getStatus() : undefined;
        const unknown =
          isPaymentOutcomeUnknown(error) ||
          (status !== undefined && status >= 500);
        if (!unknown) throw error; // definitive rejection
        lastUnknown = error;
        this.logger.warn(
          `Payment outcome unknown for ${path} (attempt ${attempt + 1}/${delays.length}); reconciling with same idempotency key`,
        );
      }
    }
    throw lastUnknown instanceof PaymentOutcomeUnknownError
      ? lastUnknown
      : new PaymentOutcomeUnknownError();
  }
  initiateTransfer(input: unknown, key: string) {
    return this.requestReconciled<any>('transactions/initiate', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(input),
    });
  }
  executeTransfer(id: string, key: string) {
    return this.requestReconciled<any>(`transactions/${id}/execute`, {
      method: 'POST',
      headers: { 'idempotency-key': key },
    });
  }
  commerceDebit(input: unknown, key: string) {
    return this.request<any>('commerce/debits', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(input),
    });
  }
  /**
   * Main-wallet credit for rider payouts. Uses PEPSA_RIDER_PAYMENT_* when set
   * (riders are provisioned on the RiderApp payment platform key); otherwise
   * falls back to the vendor PEPSA_PAYMENT_* credentials.
   * Requires COMMERCE_CREDIT_ENABLED on payment when NODE_ENV=production.
   */
  commerceCredit(input: unknown, key: string) {
    const riderBase = this.config.get<string>('PEPSA_RIDER_PAYMENT_URL');
    const riderKey = this.config.get<string>('PEPSA_RIDER_PAYMENT_API_KEY');
    return this.request<any>(
      'commerce/credits',
      {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify(input),
      },
      riderBase && riderKey
        ? { baseUrl: riderBase, apiKey: riderKey }
        : undefined,
    );
  }
  transaction(id: string) {
    return this.request<any>(`transactions/${id}`);
  }
  checkout(id: string) {
    return this.request<{
      checkout_id: string;
      user_id: string;
      amount: string;
      currency: string;
      status: string;
      paid_at: string | null;
      provider_reference: string | null;
    }>(`checkout/${id}`);
  }
  replayEvent(eventId: string, reason: string) {
    return this.request<{ event_id: string; replay_queued: boolean }>(
      `events/${encodeURIComponent(eventId)}/replay`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    );
  }
  reverseCommerceDebit(transactionId: string, reason: string, key: string) {
    return this.request<{ transaction_id: string }>(
      `commerce/debits/${encodeURIComponent(transactionId)}/reverse`,
      {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({ reason }),
      },
    );
  }
  transactions(walletId: string, query = '') {
    return this.request<any>(`wallets/${walletId}/transactions${query}`);
  }
  vas(path: string, init?: RequestInit) {
    return this.request<any>(`vas/${path}`, init);
  }
  /** VAS purchase debits the wallet: same unknown-outcome reconciliation. */
  vasPurchase(init: RequestInit) {
    return this.requestReconciled<any>('vas/purchase', init);
  }

  async createCheckout(input: {
    userId: string;
    amountMinor: number;
    idempotencyKey: string;
  }) {
    const base = this.config.get<string>('PEPSA_PAYMENT_URL');
    const key = this.config.get<string>('PEPSA_PAYMENT_API_KEY');
    if (!base || !key)
      throw new ServiceUnavailableException('Checkout is unavailable');
    try {
      const response = await fetch(
        new URL('checkout/generate', `${base.replace(/\/$/, '')}/`),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': key,
            'x-platform-api-key': key,
            'idempotency-key': input.idempotencyKey,
          },
          body: JSON.stringify({
            user_id: input.userId,
            checkout_type: 'ordinary',
            amount: (input.amountMinor / 100).toFixed(2),
            expiry_hours: 1,
          }),
          signal: AbortSignal.timeout(
            Number(this.config.get('PEPSA_PAYMENT_TIMEOUT_MS') ?? 15000),
          ),
        },
      );
      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(`Payment HTTP ${response.status}: ${errorText}`);
      }
      const body = (await response.json()) as any;
      if (!body.checkout_id || !body.dynamic_account_number || !body.expires_at)
        throw new Error('Invalid payment response');
      return {
        providerCheckoutId: String(body.checkout_id),
        providerReference: body.provider_reference
          ? String(body.provider_reference)
          : undefined,
        dynamicAccountNumber: String(body.dynamic_account_number),
        bankName: String(body.bank_name ?? '9PSB'),
        expiresAt: new Date(body.expires_at),
      };
    } catch (err) {
      this.logger.error(
        `Checkout provider call failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new BadGatewayException('Checkout provider is unavailable');
    }
  }
}
