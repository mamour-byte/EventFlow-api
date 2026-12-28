import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { PaymentGatewayModule } from '../../infrastructure/payment/payment.module';
import { OutboxModule } from '../../infrastructure/queue/outbox.module';
import { PROMO_CODE_INVENTORY_PORT } from '../orders/application/ports/promo-code-inventory.port';
import { PrismaPromoCodeInventoryAdapter } from '../orders/infrastructure/persistence/prisma-promo-code-inventory.adapter';
import { TicketTypesModule } from '../ticket-types/ticket-types.module';
import { DevPaymentsController } from './dev-payments.controller';
import { PaymentsReconciliationService } from './payments-reconciliation.service';
import { PaymentsService } from './payments.service';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [
    DatabaseModule,
    TicketTypesModule,
    OutboxModule,
    PaymentGatewayModule,
  ],
  controllers: [WebhooksController, DevPaymentsController],
  providers: [
    PaymentsService,
    PaymentsReconciliationService,
    {
      provide: PROMO_CODE_INVENTORY_PORT,
      useClass: PrismaPromoCodeInventoryAdapter,
    },
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
