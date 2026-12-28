import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../../common/audit/audit.service.js';
import { PrismaService } from '../../core/database/prisma.service.js';
import { MapsService } from '../../integrations/maps/maps.service.js';
import type { CreateQuoteDto, UpdatePricingDto } from './pricing.dto.js';
import {
  BasPricingAdapter,
  resolveDeliveryOption,
} from '../../integrations/pricing/bas-pricing.adapter.js';

@Injectable()
export class PricingService {
  constructor(
    private readonly db: PrismaService,
    private readonly maps: MapsService,
    private readonly audit: AuditService,
    // One generic Pepsa price book in BAS serves customer, vendor and
    // Open Dispatch alike (owner direction 2026-12-24). No per-tenant
    // fallback: if BAS cannot price it, the quote fails with BAS's reason.
    private readonly bas: BasPricingAdapter,
  ) {}

  async current(tenantId: string) {
    const setting = await this.db.pricingSetting.findFirst({
      where: { tenantId, active: true },
      include: { tiers: { orderBy: { tierNumber: 'asc' } } },
      orderBy: { version: 'desc' },
    });
    return setting ?? { pricePerKmMinor: null, currency: 'NGN', tiers: [] };
  }

  validate(input: UpdatePricingDto) {
    const tiers = [...input.tiers].sort((a, b) => a.tierNumber - b.tierNumber);
    if (tiers.some((tier, index) => tier.tierNumber !== index + 1))
      throw new BadRequestException('Exactly tiers 1 through 4 are required');
    if (tiers[0].minMetres !== 0)
      throw new BadRequestException('Tier 1 must start at zero metres');
    for (let index = 0; index < tiers.length; index += 1) {
      const tier = tiers[index];
      if (tier.maxMetres <= tier.minMetres)
        throw new BadRequestException(
          'Each tier maximum must exceed its minimum',
        );
      if (index && tier.minMetres !== tiers[index - 1].maxMetres)
        throw new BadRequestException('Discount tiers must be continuous');
    }
    return tiers;
  }

  calculateAmounts(
    distanceMetres: number,
    pricePerKmMinor: number,
    discountBps: number,
  ) {
    return {
      baseAmountMinor: Math.round((distanceMetres * pricePerKmMinor) / 1000),
      finalAmountMinor: Math.round(
        (distanceMetres * pricePerKmMinor * (10_000 - discountBps)) /
          (1000 * 10_000),
      ),
    };
  }

  async update(
    tenantId: string,
    actorId: string,
    key: string,
    input: UpdatePricingDto,
  ) {
    if (!key) throw new ConflictException('Idempotency-Key is required');
    const tiers = this.validate(input);
    const scope = `pricing:${tenantId}`;
    const previous = await this.db.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key } },
    });
    if (previous) return previous.responseBody;
    const response = await this.db.$transaction(async (tx) => {
      const latest = await tx.pricingSetting.findFirst({
        where: { tenantId },
        orderBy: { version: 'desc' },
      });
      await tx.pricingSetting.updateMany({
        where: { tenantId, active: true },
        data: { active: false },
      });
      const created = await tx.pricingSetting.create({
        data: {
          tenantId,
          version: (latest?.version ?? 0) + 1,
          pricePerKmMinor: input.pricePerKmMinor,
          createdById: actorId,
          tiers: { create: tiers },
        },
        include: { tiers: { orderBy: { tierNumber: 'asc' } } },
      });
      await tx.idempotencyRecord.create({
        data: {
          scope,
          key,
          actorId,
          requestHash: JSON.stringify(input),
          responseStatus: 200,
          responseBody: created as any,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      return created;
    });
    await this.audit.record({
      tenantId,
      actorId,
      action: 'pricing.updated',
      subjectId: response.id,
      metadata: { version: response.version },
    });
    return response;
  }

  async publicVendor(slug: string) {
    const vendor = await this.db.vendor.findFirst({
      where: { publicSlug: slug, status: 'APPROVED' },
      select: {
        publicSlug: true,
        businessName: true,
        phone: true,
        email: true,
        tagline: true,
        description: true,
      },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  async quote(slug: string, input: CreateQuoteDto) {
    const vendor = await this.db.vendor.findFirst({
      where: { publicSlug: slug, status: 'APPROVED' },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return this.quoteForTenant(vendor.id, input);
  }

  tierForDistance(
    distanceMetres: number,
    tiers: Array<{
      tierNumber: number;
      minMetres: number;
      maxMetres: number;
      discountBps: number;
    }>,
  ) {
    return tiers.find((candidate, index) =>
      index === 3
        ? distanceMetres >= candidate.minMetres &&
          distanceMetres <= candidate.maxMetres
        : distanceMetres >= candidate.minMetres &&
          distanceMetres < candidate.maxMetres,
    );
  }

  /**
   * Open Dispatch (general pool) fare from the generic BAS book. Interstate
   * orders price through the interstate book with the delivery option
   * defaulting to doorstep last-mile; same-city orders use last-mile.
   */
  async quoteOpenDispatch(input: {
    pickup: { address: string; city: string; state: string };
    delivery: { address: string; city: string; state: string };
    mobilityMethod: string;
    deliveryOption?: string;
    interstateServiceType?: string;
    parcel?: {
      category?: string;
      handling?: string;
      declaredValue?: number;
      weightKg?: number;
      dimensionsCm?: { length: number; width: number; height: number };
      quantity?: number;
      description?: string;
    };
  }) {
    const normalize = (value: string) =>
      value
        .trim()
        .toLowerCase()
        .replace(/\s+state$/, '');
    const interstate =
      normalize(input.pickup.state) !== normalize(input.delivery.state) ||
      normalize(input.pickup.city) !== normalize(input.delivery.city);
    if (interstate) {
      if (input.parcel?.declaredValue === undefined)
        throw new BadRequestException(
          'Declared value is required for interstate delivery (enter 0 if the parcel has no declared value)',
        );
      const quote = await this.bas.quoteInterstate({
        pickup: input.pickup,
        delivery: input.delivery,
        category: input.parcel?.category ?? 'mail_parcel',
        handling: input.parcel?.handling ?? 'GENERAL',
        declaredValue: input.parcel.declaredValue,
        weightKg: input.parcel?.weightKg ?? 1,
        dimensionsCm: input.parcel?.dimensionsCm ?? {
          length: 1,
          width: 1,
          height: 1,
        },
        quantity: input.parcel?.quantity ?? 1,
        description: input.parcel?.description ?? '',
        deliveryOption: resolveDeliveryOption(
          input.deliveryOption,
          input.interstateServiceType,
        ),
      });
      return {
        amountMinor: quote.amountMinor,
        currency: quote.currency,
        externalReference: quote.externalReference,
        deliveryType: 'interstate' as const,
        deliveryOption:
          quote.interstateBreakdown?.deliveryOption ??
          resolveDeliveryOption(
            input.deliveryOption,
            input.interstateServiceType,
          ),
        interstateBreakdown: quote.interstateBreakdown,
        interstateMessage: quote.interstateBreakdown?.interstateMessage,
      };
    }
    const quote = await this.bas.quoteLastMile({
      pickup: input.pickup,
      delivery: input.delivery,
      mobilityMethod: input.mobilityMethod,
    });
    return {
      amountMinor: quote.amountMinor,
      currency: quote.currency,
      externalReference: quote.externalReference,
      deliveryType: 'last_mile' as const,
      deliveryOption: undefined,
      interstateBreakdown: undefined,
      interstateMessage: undefined,
    };
  }

  async quoteForTenant(tenantId: string, input: CreateQuoteDto) {
    const [pickup, delivery] = await Promise.all([
      this.maps.resolveAddress(input.pickup),
      this.maps.resolveAddress(input.delivery),
    ]);
    const normalizeRegion = (value: string) =>
      value
        .trim()
        .toLowerCase()
        .replace(/\s+state$/, '');
    const sameState =
      normalizeRegion(pickup.normalizedState) ===
      normalizeRegion(delivery.normalizedState);
    const bothInLagos =
      sameState && normalizeRegion(pickup.normalizedState) === 'lagos';
    const route = await this.maps.distance(pickup, delivery);
    const interstate = bothInLagos
      ? route!.distanceMetres > 100_000
      : !sameState || pickup.normalizedCity !== delivery.normalizedCity;
    const pricingInput = {
      orderType: input.orderType,
      handling: input.handling,
      declaredValue: input.declaredValue,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
      weightKg: input.weightKg,
      quantity: input.quantity,
      mobilityMethod: input.mobilityMethod ?? 'motorcycle',
      deliveryOption: resolveDeliveryOption(
        input.deliveryOption,
        input.interstateServiceType,
      ),
      deliveryType: interstate ? 'interstate' : 'last_mile',
      pricingSource: 'bas',
    };
    if (interstate && input.declaredValue === undefined)
      throw new BadRequestException(
        'Declared value is required for interstate delivery (enter 0 if the parcel has no declared value)',
      );
    const basQuote = interstate
      ? await this.bas.quoteInterstate({
          pickup: { city: input.pickup.city, state: input.pickup.state },
          delivery: { city: input.delivery.city, state: input.delivery.state },
          category: input.orderType,
          handling: input.handling,
          declaredValue: input.declaredValue ?? 0,
          weightKg: input.weightKg ?? 1,
          dimensionsCm: {
            length: input.lengthCm ?? 1,
            width: input.widthCm ?? 1,
            height: input.heightCm ?? 1,
          },
          quantity: input.quantity,
          description: input.itemDescription ?? '',
          deliveryOption: pricingInput.deliveryOption,
        })
      : await this.bas.quoteLastMile({
          pickup: {
            address: pickup.normalizedAddress ?? pickup.address,
            city: pickup.city,
            state: pickup.state,
            landmark: pickup.landmark,
          },
          delivery: {
            address: delivery.normalizedAddress ?? delivery.address,
            city: delivery.city,
            state: delivery.state,
            landmark: delivery.landmark,
          },
          mobilityMethod: pricingInput.mobilityMethod,
        });
    const quote = await this.db.pricingQuote.create({
      data: {
        tenantId,
        pricingSettingId: null,
        publicReference: `Q-${randomBytes(8).toString('hex').toUpperCase()}`,
        pickup: pickup as any,
        delivery: delivery as any,
        pricingInput: {
          ...pricingInput,
          basQuoteReference: basQuote.externalReference,
          interstateBreakdown: basQuote.interstateBreakdown ?? null,
        },
        distanceMetres: basQuote.distanceMetres || route.distanceMetres,
        durationSeconds: basQuote.durationSeconds || route.durationSeconds,
        pricePerKmMinor: 0,
        discountBps: 0,
        baseAmountMinor: basQuote.amountMinor,
        finalAmountMinor: basQuote.amountMinor,
        currency: basQuote.currency,
        expiresAt: basQuote.expiresAt,
      },
    });
    return {
      ...quote,
      deliveryOption: interstate ? pricingInput.deliveryOption : undefined,
      interstateBreakdown: basQuote.interstateBreakdown,
      interstateMessage: basQuote.interstateBreakdown?.interstateMessage,
    };
  }
}
