import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { TICKET_INVENTORY_PORT } from '../orders/application/ports/ticket-inventory.port';
import { PrismaTicketInventoryAdapter } from './ticket-inventory.adapter';

@Module({
  imports: [DatabaseModule],
  providers: [
    PrismaTicketInventoryAdapter,
    {
      provide: TICKET_INVENTORY_PORT,
      useExisting: PrismaTicketInventoryAdapter,
    },
  ],
  exports: [TICKET_INVENTORY_PORT],
})
export class TicketTypesModule {}
