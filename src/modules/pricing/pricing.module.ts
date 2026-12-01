import { Module } from '@nestjs/common';
import {
  PricingController,
  PublicPricingController,
} from './pricing.controller.js';
import { PricingService } from './pricing.service.js';
import { BasPricingAdapter } from '../../integrations/pricing/bas-pricing.adapter.js';

@Module({
  controllers: [PricingController, PublicPricingController],
  providers: [PricingService, BasPricingAdapter],
  exports: [PricingService],
})
export class PricingModule {}
