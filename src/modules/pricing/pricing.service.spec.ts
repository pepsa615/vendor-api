import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { PricingService } from './pricing.service.js';

describe('PricingService tier policy', () => {
  const service = new PricingService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const tiers = [
    { tierNumber: 1, minMetres: 0, maxMetres: 5000, discountBps: 100 },
    { tierNumber: 2, minMetres: 5000, maxMetres: 10000, discountBps: 200 },
    { tierNumber: 3, minMetres: 10000, maxMetres: 15000, discountBps: 300 },
    { tierNumber: 4, minMetres: 15000, maxMetres: 25000, discountBps: 400 },
  ];
  it('accepts exactly four continuous metre ranges', () => {
    expect(service.validate({ pricePerKmMinor: 10000, tiers })).toEqual(tiers);
  });
  it('rejects gaps and overlaps', () => {
    expect(() =>
      service.validate({
        pricePerKmMinor: 10000,
        tiers: tiers.map((tier, index) =>
          index === 2 ? { ...tier, minMetres: 10001 } : tier,
        ),
      }),
    ).toThrow(BadRequestException);
  });
  it('rounds the final discounted amount only once to minor units', () => {
    expect(service.calculateAmounts(1555, 12_345, 333)).toEqual({
      baseAmountMinor: 19_196,
      finalAmountMinor: 18_557,
    });
  });

  it('selects the same tier band used for customer quotes', () => {
    expect(service.tierForDistance(4_999, tiers)?.tierNumber).toBe(1);
    expect(service.tierForDistance(5_000, tiers)?.tierNumber).toBe(2);
    expect(service.tierForDistance(15_000, tiers)?.tierNumber).toBe(4);
    expect(service.tierForDistance(25_000, tiers)?.tierNumber).toBe(4);
    expect(service.tierForDistance(25_001, tiers)).toBeUndefined();
  });
});

describe('PricingService BAS generic book', () => {
  const address = (city: string, state: string) => ({
    address: '1 Street',
    normalizedAddress: '1 Street, Nigeria',
    city,
    state,
    normalizedCity: city.toLowerCase(),
    normalizedState: state.toLowerCase(),
    landmark: undefined,
  });
  function build(bas: any) {
    const created: any[] = [];
    const db = {
      pricingQuote: {
        create: async ({ data }: any) => {
          created.push(data);
          return { id: 'quote-1', ...data };
        },
      },
    };
    const maps = {
      resolveAddress: async (input: any) => address(input.city, input.state),
      distance: async () => ({ distanceMetres: 12000, durationSeconds: 1800 }),
    };
    return {
      service: new PricingService(db as never, maps as never, {} as never, bas),
      created,
    };
  }
  const input = {
    pickup: { address: 'a', city: 'Ibadan', state: 'Oyo', country: 'NG' },
    delivery: { address: 'b', city: 'Lagos', state: 'Lagos', country: 'NG' },
    orderType: 'mail_parcel',
    handling: 'GENERAL',
    declaredValue: 0,
    weightKg: 1,
    quantity: 1,
    inspectionConsent: true,
  } as never;

  it('prices interstate quotes from BAS with no per-tenant setting', async () => {
    let seen: any;
    const bas = {
      quoteInterstate: async (value: any) => {
        seen = value;
        return {
          externalReference: 'bas-q',
          amountMinor: 540000,
          currency: 'NGN',
          distanceMetres: 0,
          durationSeconds: 0,
          expiresAt: new Date(),
          interstateBreakdown: {
            deliveryOption: 'last_mile',
            lastMileCharge: 1200,
            pricePerKg: 2500,
          },
        };
      },
      quoteLastMile: async () => {
        throw new Error('must not be called');
      },
    };
    const { service, created } = build(bas);
    const quote: any = await service.quoteForTenant('tenant-1', input);
    expect(quote.finalAmountMinor).toBe(540000);
    expect(created[0].pricingSettingId).toBeNull();
    expect(created[0].pricingInput.pricingSource).toBe('bas');
    // Vendor default is doorstep; declared value is always sent.
    expect(seen.deliveryOption).toBe('last_mile');
    expect(seen.declaredValue).toBe(0);
    expect(quote.deliveryOption).toBe('last_mile');
    expect(quote.interstateBreakdown.lastMileCharge).toBe(1200);
  });

  it('requires declared value for interstate quotes', async () => {
    const bas = {
      quoteInterstate: async () => {
        throw new Error('must not be called');
      },
      quoteLastMile: async () => {
        throw new Error('must not be called');
      },
    };
    const { service } = build(bas);
    const { declaredValue: _omitted, ...withoutDeclared } = input as any;
    await expect(
      service.quoteForTenant('tenant-1', withoutDeclared as never),
    ).rejects.toThrow(/Declared value is required/);
  });

  it('prices same-city quotes as BAS last-mile, default motorcycle', async () => {
    let seen: any;
    const bas = {
      quoteInterstate: async () => {
        throw new Error('must not be called');
      },
      quoteLastMile: async (value: any) => {
        seen = value;
        return {
          externalReference: 'bas-lm',
          amountMinor: 250000,
          currency: 'NGN',
          distanceMetres: 9000,
          durationSeconds: 1200,
          expiresAt: new Date(),
        };
      },
    };
    const { service } = build(bas);
    const quote: any = await service.quoteForTenant('tenant-1', {
      ...(input as object),
      pickup: { address: 'a', city: 'Ikeja', state: 'Lagos', country: 'NG' },
      delivery: { address: 'b', city: 'Ikeja', state: 'Lagos', country: 'NG' },
    } as never);
    expect(quote.finalAmountMinor).toBe(250000);
    expect(seen.mobilityMethod).toBe('motorcycle');
  });
});
