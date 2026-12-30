import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AddressDto } from '../../common/dto/address.dto.js';

export class ContactDto {
  @IsString() @MaxLength(120) name: string;
  @IsString() @MaxLength(24) phone: string;
  @IsOptional() @IsEmail() email?: string;
}

export class CreateVendorOrderDto {
  @ValidateNested() @Type(() => ContactDto) sender: ContactDto;
  @ValidateNested() @Type(() => ContactDto) receiver: ContactDto;
  @ValidateNested() @Type(() => AddressDto) pickup: AddressDto;
  @ValidateNested() @Type(() => AddressDto) delivery: AddressDto;
  @IsIn([
    'food_essentials',
    'pharmaceutical',
    'mail_parcel',
    'laundry_clothing',
    'electronics_gadgets',
    'large_item',
  ])
  orderType: string;
  @IsIn([
    'GENERAL',
    'FRAGILE',
    'PERISHABLE',
    'HAZARDOUS',
    'SENSITIVE',
    'OVERSIZE',
  ])
  handling: string;
  @IsOptional() @IsNumber() @Min(0) declaredValue?: number;
  @IsOptional() @IsNumber() @Min(0.1) @Max(1000) lengthCm?: number;
  @IsOptional() @IsNumber() @Min(0.1) @Max(1000) widthCm?: number;
  @IsOptional() @IsNumber() @Min(0.1) @Max(1000) heightCm?: number;
  @IsOptional() @IsNumber() @Min(0.01) weightKg?: number;
  @IsInt() @Min(1) @Max(1000) quantity: number;
  @IsIn([true]) inspectionConsent: true;
  @IsOptional() @IsString() @MaxLength(500) itemDescription?: string;
  @IsIn(['INSTANT', 'SCHEDULED']) deliveryStatus: string;
  @IsOptional() @IsDateString() scheduledStart?: string;
  @IsOptional() @IsDateString() scheduledEnd?: string;
  @IsBoolean() fragile: boolean;
  @IsOptional() @IsIn(['SMALL', 'MEDIUM', 'LARGE']) sizeEstimate?: string;
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() senderCustomerId?: string;
  @IsOptional() @IsString() receiverCustomerId?: string;
  @IsOptional() @IsBoolean() saveSender?: boolean;
  @IsOptional() @IsBoolean() saveReceiver?: boolean;
  @IsOptional()
  @IsIn([
    'bicycle',
    'motorcycle',
    'tricycle',
    'car',
    'van',
    'truck',
    'large_truck',
  ])
  mobilityMethod?: string;
  // Interstate v4 hub vs doorstep; omitted defaults to last_mile.
  @IsOptional() @IsIn(['hub', 'last_mile']) deliveryOption?: string;
  // Deprecated v3 service type; mapped onto deliveryOption.
  @IsOptional()
  @IsIn([
    'standard_package',
    'standard_express',
    'prime_package',
    'prime_express',
  ])
  interstateServiceType?: string;
  @IsOptional() @IsString() quoteReference?: string;
}

export class CreateCustomerOrderDto extends CreateVendorOrderDto {
  @IsString() declare quoteReference: string;
}

export class OrderListQueryDto {
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsString() status?: string;
  /**
   * Omitted (default): customer orders only — EXTERNAL_PARTNER delivery-report
   * records (parcels Pepsa sent to the vendor's rider) are excluded.
   * `source=EXTERNAL_PARTNER` fetches the delivery report explicitly;
   * `source=ALL` fetches every source (pre-2026-12-30 default behaviour).
   */
  @IsOptional()
  @IsIn(['VENDOR_DIRECT', 'CUSTOMER_LINK', 'EXTERNAL_PARTNER', 'ALL'])
  source?: string;
  @IsOptional() @IsString() @MaxLength(120) partnerId?: string;
  /** Business-date range: occurredAt for delivery-report records, else createdAt. `to` is exclusive. */
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
}

export class PaymentAccountDto {
  @IsString() externalCheckoutUserId: string;
}

export class PaymentWebhookDataDto {
  @IsOptional() @IsString() checkoutId?: string;
  @IsString() externalUserId!: string;
  @IsString() amount!: string;
  @IsString() currency!: string;
  @IsOptional() @IsString() paymentReference?: string;
  @IsOptional() @IsString() transactionId?: string;
  @IsOptional() @IsString() reference?: string | null;
  @IsOptional() @IsString() settlementEntryId?: string;
  @IsOptional() @IsString() status?: string;
}

export class PaymentWebhookDto {
  @IsString() eventId: string;
  @IsIn([
    'checkout.paid',
    'checkout.expired',
    'checkout.failed',
    'wallet.credited',
    'wallet.debited',
  ])
  eventType: string;
  @IsInt() schemaVersion: number;
  @IsString() platformId: string;
  @IsString() aggregateType: string;
  @IsString() aggregateId: string;
  @IsDateString() occurredAt: string;
  @ValidateNested()
  @Type(() => PaymentWebhookDataDto)
  data!: PaymentWebhookDataDto;
}
