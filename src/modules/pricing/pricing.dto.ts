import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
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

export { AddressDto };

export class DiscountTierDto {
  @IsInt() @Min(1) @Max(4) tierNumber: number;
  @IsInt() @Min(0) minMetres: number;
  @IsInt() @Min(1) maxMetres: number;
  @IsInt() @Min(0) @Max(10_000) discountBps: number;
}

export class UpdatePricingDto {
  @IsInt() @Min(1) pricePerKmMinor: number;
  @IsArray()
  @ArrayMinSize(4)
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => DiscountTierDto)
  tiers: DiscountTierDto[];
}

export class CreateQuoteDto {
  @ValidateNested() @Type(() => AddressDto) pickup: AddressDto;
  @ValidateNested() @Type(() => AddressDto) delivery: AddressDto;
  @IsString() orderType: string;
  @IsString() handling: string;
  @IsOptional() @IsNumber() @Min(0) declaredValue?: number;
  @IsOptional() @IsNumber() @Min(0.1) lengthCm?: number;
  @IsOptional() @IsNumber() @Min(0.1) widthCm?: number;
  @IsOptional() @IsNumber() @Min(0.1) heightCm?: number;
  @IsOptional() @IsNumber() @Min(0.01) weightKg?: number;
  @IsInt() @Min(1) quantity: number;
  @IsBoolean() inspectionConsent: boolean;
  @IsOptional() @IsString() @MaxLength(500) itemDescription?: string;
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
  // Interstate v4: hub collection vs doorstep; omitted defaults to
  // last_mile for vendor flows.
  @IsOptional() @IsIn(['hub', 'last_mile']) deliveryOption?: string;
  // Deprecated v3 service type; mapped onto deliveryOption, never sent to BAS.
  @IsOptional()
  @IsIn([
    'standard_package',
    'standard_express',
    'prime_package',
    'prime_express',
  ])
  interstateServiceType?: string;
}
