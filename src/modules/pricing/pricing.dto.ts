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

export class QuoteContactDto {
  @IsString() @MaxLength(120) name: string;
  @IsString() @MaxLength(24) phone: string;
  @IsOptional() @IsString() email?: string;
}

export class CreateQuoteDto {
  @ValidateNested() @Type(() => AddressDto) pickup: AddressDto;
  @ValidateNested() @Type(() => AddressDto) delivery: AddressDto;
  @ValidateNested() @Type(() => QuoteContactDto) sender: QuoteContactDto;
  @ValidateNested() @Type(() => QuoteContactDto) receiver: QuoteContactDto;
  @IsString() orderType: string;
  @IsString() handling: string;
  @IsNumber() @Min(0) declaredValue: number;
  @IsNumber() @Min(0.1) lengthCm: number;
  @IsNumber() @Min(0.1) widthCm: number;
  @IsNumber() @Min(0.1) heightCm: number;
  @IsNumber() @Min(0.01) weightKg: number;
  @IsInt() @Min(1) quantity: number;
  @IsBoolean() inspectionConsent: boolean;
  @IsString() @MaxLength(500) itemDescription: string;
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
}
