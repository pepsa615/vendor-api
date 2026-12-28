import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type DeliveryOption = 'hub' | 'last_mile';

export type InterstateBreakdown = {
  deliveryOption?: DeliveryOption;
  hubCollectionOnly?: boolean;
  interstateMessage?: string;
  lastMileCharge?: number;
  pricePerKg?: number;
  originZone?: string;
  destinationZone?: string;
  baseCharge?: number;
  insuranceCharge?: number;
};

/**
 * Resolve the v4 delivery option: explicit wins; a deprecated v3 service
 * type maps onto its equivalent (standard_* hub, prime_* doorstep); neither
 * defaults to doorstep last-mile for vendor/Open Dispatch flows.
 */
export function resolveDeliveryOption(
  deliveryOption?: string | null,
  interstateServiceType?: string | null,
): DeliveryOption {
  if (deliveryOption === 'hub' || deliveryOption === 'last_mile')
    return deliveryOption;
  if (interstateServiceType?.startsWith('standard_')) return 'hub';
  return 'last_mile';
}

function pickBreakdown(
  source: Record<string, unknown> | undefined,
): InterstateBreakdown | undefined {
  if (!source) return undefined;
  const breakdown: InterstateBreakdown = {};
  if (source.deliveryOption === 'hub' || source.deliveryOption === 'last_mile')
    breakdown.deliveryOption = source.deliveryOption;
  if (typeof source.hubCollectionOnly === 'boolean')
    breakdown.hubCollectionOnly = source.hubCollectionOnly;
  for (const field of [
    'lastMileCharge',
    'pricePerKg',
    'baseCharge',
    'insuranceCharge',
  ] as const) {
    const value = Number(source[field]);
    if (source[field] !== undefined && Number.isFinite(value))
      breakdown[field] = value;
  }
  if (breakdown.insuranceCharge === undefined) {
    const value = Number(source.insuranceAmount);
    if (source.insuranceAmount !== undefined && Number.isFinite(value))
      breakdown.insuranceCharge = value;
  }
  for (const field of [
    'interstateMessage',
    'originZone',
    'destinationZone',
  ] as const) {
    if (typeof source[field] === 'string' && source[field])
      breakdown[field] = source[field] as string;
  }
  return Object.keys(breakdown).length ? breakdown : undefined;
}

export type BasInterstateQuoteInput = {
  pickup: object;
  delivery: object;
  category: string;
  handling: string;
  declaredValue: number;
  weightKg: number;
  dimensionsCm: { length: number; width: number; height: number };
  quantity: number;
  description: string;
  deliveryOption?: DeliveryOption;
  /** Deprecated v3 service type; mapped onto deliveryOption, never sent. */
  interstateServiceType?: string;
};

export type BasAddress = {
  address: string;
  city: string;
  state: string;
  country?: string;
  landmark?: string;
  postalCode?: string;
};

export type BasLastMileQuoteInput = {
  pickup: BasAddress;
  delivery: BasAddress;
  mobilityMethod: string;
};

export type BasQuote = {
  externalReference: string;
  interstateBreakdown?: InterstateBreakdown;
  amountMinor: number;
  currency: string;
  distanceMetres: number;
  durationSeconds: number;
  expiresAt: Date;
};

type Token = { value: string; expiresAt: number };

const BAS_CATEGORIES: Record<string, string> = {
  food_essentials: 'Food and Essentials',
  pharmaceutical: 'Pharmaceutical Items',
  mail_parcel: 'Mail and Small Parcel',
  laundry_clothing: 'Laundry and Clothes',
  electronics_gadgets: 'Electronics and Gadgets',
  large_item: 'Large Items and Others',
};

@Injectable()
export class BasPricingAdapter {
  private token?: Token;

  constructor(private readonly config: ConfigService) {}

  async quoteInterstate(input: BasInterstateQuoteInput): Promise<BasQuote> {
    const category = BAS_CATEGORIES[input.category] ?? input.category;
    const pickup = input.pickup as Record<string, unknown>;
    const delivery = input.delivery as Record<string, unknown>;
    return this.postQuote({
      deliveryType: 'interstate',
      originState: String(pickup.state ?? ''),
      destinationState: String(delivery.state ?? ''),
      originCity: String(pickup.city ?? ''),
      destinationCity: String(delivery.city ?? ''),
      weightKg: input.weightKg,
      orderType: category,
      declaredValue: input.declaredValue,
      deliveryOption: resolveDeliveryOption(
        input.deliveryOption,
        input.interstateServiceType,
      ),
      metadata: {
        source: 'vendor',
        category,
        handling: input.handling,
        declaredValue: input.declaredValue,
        dimensionsCm: input.dimensionsCm,
        quantity: input.quantity,
        description: input.description,
      },
    });
  }

  async quoteLastMile(input: BasLastMileQuoteInput): Promise<BasQuote> {
    const address = (value: BasAddress) => ({
      address: value.address,
      city: value.city,
      state: value.state,
      country: value.country ?? 'Nigeria',
      ...(value.landmark ? { landmark: value.landmark } : {}),
      ...(value.postalCode ? { postalCode: value.postalCode } : {}),
    });
    return this.postQuote({
      deliveryType: 'last_mile',
      origin: address(input.pickup),
      destination: address(input.delivery),
      mobilityMethod: input.mobilityMethod,
      metadata: { source: 'vendor' },
    });
  }

  private async postQuote(body: Record<string, unknown>): Promise<BasQuote> {
    const base = this.required('BAS_API_URL');
    const token = await this.accessToken(base);
    let response: Response;
    try {
      response = await fetch(`${base}/v1/pricing/quotes`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ServiceUnavailableException(
        'Pricing service is unavailable. Please try again shortly.',
      );
    }
    const payload = (await response.json().catch(() => ({}))) as {
      data?: Record<string, unknown>;
      message?: string;
      error?: { code?: string; message?: string };
    };
    if (!response.ok) {
      const message = payload.error?.message ?? payload.message;
      // BAS 4xx carries a specific, client-safe reason (route unavailable,
      // unpriced state): surface it, do not mask it as an outage and never
      // fall back to another price book. The bulk threshold gets a clean
      // message instead of the raw BULK_COURIER_REQUIRED token.
      if (response.status >= 400 && response.status < 500 && message)
        throw new BadRequestException(
          /bulk_courier_required|bulk courier/i.test(message)
            ? 'Parcels of 100 kg and above need our bulk courier service and cannot be priced online. Please contact Pepsa support to arrange a bulk shipment.'
            : message,
        );
      throw new ServiceUnavailableException(
        'Pricing service is unavailable. Please try again shortly.',
      );
    }
    const data = payload.data;
    if (!data?.id || !Number.isFinite(Number(data.quotedAmount)))
      throw new ServiceUnavailableException('BAS returned an invalid quote');
    const breakdown = data.breakdown as Record<string, unknown> | undefined;
    const snapshot = data.pricingSnapshot as
      Record<string, unknown> | undefined;
    return {
      interstateBreakdown:
        pickBreakdown(breakdown) ??
        pickBreakdown(
          snapshot?.breakdown as Record<string, unknown> | undefined,
        ) ??
        pickBreakdown(snapshot) ??
        pickBreakdown(data),
      externalReference: String(data.id),
      amountMinor: Math.round(Number(data.quotedAmount) * 100),
      currency: String(data.currency ?? 'NGN'),
      distanceMetres: Math.round(
        Number(breakdown?.distanceKm ?? data.distanceKm ?? 0) * 1000,
      ),
      durationSeconds: Math.round(
        Number(breakdown?.durationSeconds ?? data.durationSeconds ?? 0),
      ),
      expiresAt: new Date(String(data.expiresAt ?? Date.now() + 15 * 60_000)),
    };
  }

  private async accessToken(base: string) {
    if (this.token && this.token.expiresAt > Date.now() + 30_000)
      return this.token.value;
    const response = await fetch(`${base}/v1/auth/token`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.required('BAS_API_KEY')}`,
        'x-pepsa-secret': this.required('BAS_API_SECRET'),
      },
    });
    const payload = (await response.json().catch(() => ({}))) as {
      data?: { accessToken?: string; expiresIn?: number };
    };
    if (!response.ok || !payload.data?.accessToken)
      throw new ServiceUnavailableException('BAS authentication failed');
    this.token = {
      value: payload.data.accessToken,
      expiresAt: Date.now() + Number(payload.data.expiresIn ?? 300) * 1000,
    };
    return this.token.value;
  }

  private required(key: string) {
    const value = this.config.get<string>(key)?.replace(/\/$/, '');
    if (!value)
      throw new ServiceUnavailableException(`${key} is not configured`);
    return value;
  }
}
