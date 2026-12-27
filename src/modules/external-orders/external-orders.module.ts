import { Module } from '@nestjs/common';
import { PeopleModule } from '../people/people.module.js';
import { InternalRiderExternalEarningsController } from './external-orders.controller.js';
import { ExternalOrdersService } from './external-orders.service.js';

@Module({
  imports: [PeopleModule],
  controllers: [InternalRiderExternalEarningsController],
  providers: [ExternalOrdersService],
  exports: [ExternalOrdersService],
})
export class ExternalOrdersModule {}
