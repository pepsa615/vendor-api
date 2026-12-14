import { afterEach, describe, expect, it, vi } from 'vitest';
import { BasPricingAdapter } from './bas-pricing.adapter.js';

describe('BasPricingAdapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the pricing-only endpoint without sender or receiver contacts', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { accessToken: 'token', expiresIn: 300 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              id: 'quote-id',
              quotedAmount: 12500,
              currency: 'NGN',
              expiresAt: '2026-12-14T12:00:00.000Z',
              breakdown: { distanceKm: 620, durationSeconds: 28_800 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const config = {
      get: (key: string) =>
        ({
          BAS_API_URL: 'https://bas.example/v1/'.replace('/v1/', ''),
          BAS_API_KEY: 'key',
          BAS_API_SECRET: 'secret',
        })[key],
    };
    const adapter = new BasPricingAdapter(config as never);

    const quote = await adapter.quoteInterstate({
      pickup: { state: 'Lagos', city: 'Ikeja' },
      delivery: { state: 'Abuja', city: 'Garki' },
      category: 'mail_parcel',
      handling: 'STANDARD',
      declaredValue: 50_000,
      weightKg: 2,
      dimensionsCm: { length: 20, width: 10, height: 5 },
      quantity: 1,
      description: 'Documents',
    });

    const quoteCall = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(quoteCall[0]).toBe('https://bas.example/v1/pricing/quotes');
    const body = JSON.parse(String(quoteCall[1].body)) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      deliveryType: 'interstate',
      originState: 'Lagos',
      destinationState: 'Abuja',
      weightKg: 2,
    });
    expect(body).not.toHaveProperty('sender');
    expect(body).not.toHaveProperty('receiver');
    expect(quote).toMatchObject({
      externalReference: 'quote-id',
      amountMinor: 1_250_000,
      distanceMetres: 620_000,
      durationSeconds: 28_800,
    });
  });
});
