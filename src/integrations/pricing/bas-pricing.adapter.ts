import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';

export type BasInterstateQuoteInput = {
  pickup: object;
  delivery: object;
  sender: { name: string; phone: string; email?: string };
  receiver: { name: string; phone: string; email?: string };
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
    const response = await fetch(`${base}/v1/orders/quote`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        clientReferenceId: `VENDOR-${randomUUID()}`,
        deliveryType: 'interstate',
        interstateServiceType: 'standard_package',
        pickup: { ...input.pickup, country: 'NG', contact: input.sender },
        delivery: { ...input.delivery, country: 'NG', contact: input.receiver },
        interstateItem: {
          name: category,
          value: input.declaredValue,
          weightKg: input.weightKg,
          description: input.description,
          quantity: input.quantity,
        },
        parcel: {
          category,
          description: input.description,
          weightKg: input.weightKg,
          dimensionsCm: input.dimensionsCm,
          quantity: input.quantity,
          declaredValue: input.declaredValue,
          handling: input.handling,
          inspectionConsent: true,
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
      distanceMetres: Math.round(Number(data.distanceKm ?? 0) * 1000),
      durationSeconds: Math.round(Number(data.durationSeconds ?? 0)),
      expiresAt: new Date(Date.now() + 15 * 60_000),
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
