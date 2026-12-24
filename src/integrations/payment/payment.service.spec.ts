import { HttpException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPaymentOutcomeUnknown, PaymentService } from './payment.service.js';

const config = {
  get: (key: string) =>
    ({
      PEPSA_PAYMENT_URL: 'https://pay.example/v1',
      PEPSA_PAYMENT_API_KEY: 'test-key',
      PEPSA_PAYMENT_TIMEOUT_MS: '5000',
    })[key],
} as never;

afterEach(() => vi.unstubAllGlobals());

describe('PaymentService transfer outcome reconciliation', () => {
  it('timeout then replay with SAME idempotency key returns success (no false failure, no new key)', async () => {
    const keys: string[] = [];
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: any) => {
        calls += 1;
        keys.push(init.headers['idempotency-key']);
        if (calls === 1) throw new Error('The operation timed out');
        return {
          ok: true,
          status: 200,
          json: async () => ({ transaction_id: 'tx1', status: 'successful' }),
        };
      }),
    );
    const svc = new PaymentService(config);
    const out = await svc.executeTransfer('tx1', 'key-1:execute');
    expect(out.status).toBe('successful');
    expect(keys).toEqual(['key-1:execute', 'key-1:execute']);
  });

  it('definitive provider rejection (4xx) is returned immediately, not retried', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return {
          ok: false,
          status: 402,
          json: async () => ({
            error: { message: 'Insufficient funds', code: 'INSUFFICIENT' },
          }),
        };
      }),
    );
    const svc = new PaymentService(config);
    await expect(svc.executeTransfer('tx1', 'k')).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(calls).toBe(1);
  });

  it('persistent unknown outcome raises TRANSFER_OUTCOME_UNKNOWN, never a definitive failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    const svc = new PaymentService(config);
    const promise = svc.initiateTransfer({ amount: '1.00' }, 'k:init');
    const assertion = expect(promise).rejects.toSatisfy(
      isPaymentOutcomeUnknown,
    );
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
  });
});
