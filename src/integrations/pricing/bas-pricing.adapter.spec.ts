import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BasPricingAdapter } from './bas-pricing.adapter.js';

const config = {
  get: (key: string) =>
    ({
      BAS_API_URL: 'https://bas.example',
      BAS_API_KEY: 'pk_test_x',
      BAS_API_SECRET: 'secret',
    })[key],
} as never;

function mockFetch(quoteResponse: { status: number; body: unknown }) {
  const calls: Array<{ url: string; body?: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/v1/auth/token'))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: { accessToken: 'tok', expiresIn: 300 },
          }),
        };
      return {
        ok: quoteResponse.status < 300,
        status: quoteResponse.status,
        json: async () => quoteResponse.body,
      };
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('BasPricingAdapter', () => {
  it('quotes last-mile from the generic BAS book', async () => {
    const calls = mockFetch({
      status: 201,
      body: {
        data: {
          id: 'q1',
          quotedAmount: 1234.5,
          currency: 'NGN',
          breakdown: { distanceKm: 8.2, durationSeconds: 1500 },
        },
      },
    });
    const quote = await new BasPricingAdapter(config).quoteLastMile({
      pickup: { address: '1 Allen', city: 'Ikeja', state: 'Lagos' },
      delivery: { address: '2 Adeola', city: 'VI', state: 'Lagos' },
      mobilityMethod: 'motorcycle',
    });
    expect(quote.amountMinor).toBe(123450);
    expect(quote.distanceMetres).toBe(8200);
    const sent = calls.find((c) => c.url.endsWith('/v1/pricing/quotes'))!.body;
    expect(sent.deliveryType).toBe('last_mile');
    expect(sent.mobilityMethod).toBe('motorcycle');
    expect(sent.origin.country).toBe('Nigeria');
  });

  it('passes interstate service type and category mapping', async () => {
    const calls = mockFetch({
      status: 201,
      body: { data: { id: 'q2', quotedAmount: 5400, currency: 'NGN' } },
    });
    const quote = await new BasPricingAdapter(config).quoteInterstate({
      pickup: { city: 'Ibadan', state: 'Oyo' },
      delivery: { city: 'Lagos', state: 'Lagos' },
      category: 'mail_parcel',
      handling: 'GENERAL',
      declaredValue: 0,
      weightKg: 1,
      dimensionsCm: { length: 1, width: 1, height: 1 },
      quantity: 1,
      description: '',
      interstateServiceType: 'prime_express',
    });
    expect(quote.amountMinor).toBe(540000);
    const sent = calls.find((c) => c.url.endsWith('/v1/pricing/quotes'))!.body;
    expect(sent.interstateServiceType).toBe('prime_express');
    expect(sent.orderType).toBe('Mail and Small Parcel');
  });

  it('surfaces BAS 422 reason as BadRequest, not an outage', async () => {
    mockFetch({
      status: 422,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'No mobility rate configured',
        },
      },
    });
    await expect(
      new BasPricingAdapter(config).quoteLastMile({
        pickup: { address: 'a', city: 'Kano', state: 'Kano' },
        delivery: { address: 'b', city: 'Kano', state: 'Kano' },
        mobilityMethod: 'motorcycle',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('maps BAS 5xx to ServiceUnavailable', async () => {
    mockFetch({ status: 502, body: { error: { message: 'boom' } } });
    await expect(
      new BasPricingAdapter(config).quoteLastMile({
        pickup: { address: 'a', city: 'Ikeja', state: 'Lagos' },
        delivery: { address: 'b', city: 'VI', state: 'Lagos' },
        mobilityMethod: 'car',
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
