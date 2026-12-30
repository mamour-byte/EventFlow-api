import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { OutboxModule } from '../../infrastructure/queue/outbox.module';
import { PaymentsModule } from '../payments/payments.module';
import { TicketTypesModule } from '../ticket-types/ticket-types.module';
import { TicketsModule } from '../tickets/tickets.module';
import { CancelOrderUseCase } from './application/use-cases/cancel-order/cancel-order.use-case';
import { CreateOrderUseCase } from './application/use-cases/create-order/create-order.use-case';
import { ExpireOrderUseCase } from './application/use-cases/expire-order/expire-order.use-case';
import { GetOrderUseCase } from './application/use-cases/get-order/get-order.use-case';
import { ListMyOrdersUseCase } from './application/use-cases/list-my-orders/list-my-orders.use-case';
import { PROMO_CODE_INVENTORY_PORT } from './application/ports/promo-code-inventory.port';
import { ORDER_REPOSITORY } from './domain/repositories/order.repository';
import { OrderPricingService } from './domain/services/order-pricing.service';
import { PrismaOrderRepository } from './infrastructure/persistence/prisma-order.repository';
import { PrismaPromoCodeInventoryAdapter } from './infrastructure/persistence/prisma-promo-code-inventory.adapter';
import { OrderAccessTokenService } from './infrastructure/services/order-access-token.service';
import { OrderExpirationSweeper } from './infrastructure/services/order-expiration.sweeper';
import { MeOrdersController } from './presentation/http/me-orders.controller';
import { OrdersController } from './presentation/http/orders.controller';

@Module({
  imports: [
    DatabaseModule,
    TicketTypesModule,
    PaymentsModule,
    OutboxModule,
    TicketsModule,
  ],
  controllers: [OrdersController, MeOrdersController],
  providers: [
    OrderPricingService,
    OrderAccessTokenService,
    CreateOrderUseCase,
    GetOrderUseCase,
    ListMyOrdersUseCase,
    CancelOrderUseCase,
    ExpireOrderUseCase,
    OrderExpirationSweeper,
    {
      provide: ORDER_REPOSITORY,
      useClass: PrismaOrderRepository,
    },
    {
      provide: PROMO_CODE_INVENTORY_PORT,
      useClass: PrismaPromoCodeInventoryAdapter,
    },
  ],
  exports: [ExpireOrderUseCase],
})
export class OrdersModule {}
