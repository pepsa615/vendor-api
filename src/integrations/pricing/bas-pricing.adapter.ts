import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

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

  async quoteInterstate(input: BasInterstateQuoteInput) {
    const base = this.required('BAS_API_URL');
    const token = await this.accessToken(base);
    const category = BAS_CATEGORIES[input.category] ?? input.category;
    const pickup = input.pickup as Record<string, unknown>;
    const delivery = input.delivery as Record<string, unknown>;
    const response = await fetch(`${base}/v1/pricing/quotes`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        deliveryType: 'interstate',
        originState: String(pickup.state ?? ''),
        destinationState: String(delivery.state ?? ''),
        originCity: String(pickup.city ?? ''),
        destinationCity: String(delivery.city ?? ''),
        weightKg: input.weightKg,
        metadata: {
          source: 'vendor',
          category,
          handling: input.handling,
          declaredValue: input.declaredValue,
          dimensionsCm: input.dimensionsCm,
          quantity: input.quantity,
          description: input.description,
        },
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      data?: Record<string, unknown>;
      message?: string;
    };
    if (!response.ok)
      throw new ServiceUnavailableException(
        payload.message ||
          `BAS rejected the interstate quote (${response.status})`,
      );
    const data = payload.data;
    if (!data?.id || !Number.isFinite(Number(data.quotedAmount)))
      throw new ServiceUnavailableException(
        'BAS returned an invalid interstate quote',
      );
    return {
      externalReference: String(data.id),
      amountMinor: Math.round(Number(data.quotedAmount) * 100),
      currency: String(data.currency ?? 'NGN'),
      distanceMetres: Math.round(
        Number(
          (data.breakdown as Record<string, unknown> | undefined)?.distanceKm ??
            data.distanceKm ??
            0,
        ) * 1000,
      ),
      durationSeconds: Math.round(
        Number(
          (data.breakdown as Record<string, unknown> | undefined)
            ?.durationSeconds ??
            data.durationSeconds ??
            0,
        ),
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
