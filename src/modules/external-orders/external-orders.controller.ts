import {
  Controller,
  Get,
  Query,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RiderPresenceGuard } from '../people/rider-presence.guard.js';
import { ExternalOrdersService } from './external-orders.service.js';

/**
 * Rider-backend read of record-only external-order earnings.
 * Canonical path follows the existing internal rider channel
 * (internal/v1/riders/presence); internal/rider/* is kept as an alias.
 * Both are excluded from the global `api` prefix in main.ts.
 */
@ApiTags('Rider external earnings')
@ApiBearerAuth()
@UseGuards(RiderPresenceGuard)
@Controller({
  path: ['internal/v1/rider', 'internal/rider'],
  version: VERSION_NEUTRAL,
})
export class InternalRiderExternalEarningsController {
  constructor(private readonly externalOrders: ExternalOrdersService) {}

  @Get('external-earnings')
  externalEarnings(@Query() query: Record<string, string>) {
    return this.externalOrders.riderExternalEarnings(
      new URLSearchParams(query),
    );
  }
}
