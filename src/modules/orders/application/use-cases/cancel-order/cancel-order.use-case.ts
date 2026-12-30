import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '../../../../../generated/prisma/client.js';
import {
  OrderStatus,
  PaymentStatus,
} from '../../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../../../infrastructure/queue/outbox.service';
import { ORDER_CANCELLED_EVENT } from '../../../../../shared/events/outbox-event-types';
import { PaymentsService } from '../../../../payments/payments.service';
import { TICKET_INVENTORY_PORT } from '../../ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../../ports/ticket-inventory.port';
import { PROMO_CODE_INVENTORY_PORT } from '../../ports/promo-code-inventory.port';
import type { PromoCodeInventoryPort } from '../../ports/promo-code-inventory.port';
import { OrderEntity } from '../../../domain/entities/order.entity';
import { OrderCannotBeCancelledException } from '../../../domain/exceptions/order-expired.exception';
import {
  OrderAccessDeniedException,
  OrderNotFoundException,
} from '../../../domain/exceptions/order-not-found.exception';
import { OrderMapper } from '../../../infrastructure/persistence/order.mapper';
import { canAccessOrder } from '../../order-access.util';
import type { OrderAccessUser } from '../../order-access.util';
import { OrderAccessTokenService } from '../../../infrastructure/services/order-access-token.service';

@Injectable()
export class CancelOrderUseCase {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TICKET_INVENTORY_PORT)
    private readonly inventory: TicketInventoryPort,
    @Inject(PROMO_CODE_INVENTORY_PORT)
    private readonly promoInventory: PromoCodeInventoryPort,
    private readonly payments: PaymentsService,
    private readonly outbox: OutboxService,
    private readonly accessTokens: OrderAccessTokenService,
  ) {}

  async execute(
    reference: string,
    accessToken: string | undefined,
    user?: OrderAccessUser | null,
  ): Promise<OrderEntity> {
    const raw = await this.prisma.order.findUnique({
      where: { reference },
      select: {
        id: true,
        userId: true,
        buyerEmail: true,
        accessTokenHash: true,
      },
    });
    if (!raw) throw new OrderNotFoundException(reference);
    if (
      !canAccessOrder(
        raw,
        accessToken,
        user,
        (token, hash) => this.accessTokens.verify(token, hash),
      )
    ) {
      throw new OrderAccessDeniedException();
    }

    return this.prisma.withTransaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "Order" WHERE "id" = ${raw.id}::uuid FOR UPDATE
      `);

      const current = await tx.order.findUnique({
        where: { id: raw.id },
        include: { items: true },
      });
      if (!current) throw new OrderNotFoundException(reference);

      // Idempotent cancel
      if (current.status === OrderStatus.CANCELLED) {
        return OrderMapper.toDomain(current);
      }
      if (current.status !== OrderStatus.PENDING_PAYMENT) {
        throw new OrderCannotBeCancelledException(
          `Impossible d'annuler une commande au statut ${current.status}.`,
          { status: current.status },
        );
      }

      const transitioned = await tx.order.updateMany({
        where: { id: current.id, status: OrderStatus.PENDING_PAYMENT },
        data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
      });
      if (transitioned.count !== 1) {
        throw new OrderCannotBeCancelledException();
      }

      await this.inventory.releaseReservation(
        tx,
        current.items.map((item) => ({
          ticketTypeId: item.ticketTypeId,
          quantity: item.quantity,
        })),
      );
      await this.payments.expireOpenPayments(
        tx,
        current.id,
        PaymentStatus.CANCELLED,
      );

      if (current.promoCodeId) {
        await this.promoInventory.releaseRedemption(tx, current.promoCodeId);
      }

      await this.outbox.enqueue(tx, {
        type: ORDER_CANCELLED_EVENT,
        aggregateType: 'Order',
        aggregateId: current.id,
        payload: { orderId: current.id, reference: current.reference },
        deduplicationKey: `order.cancelled:${current.id}`,
      });

      const updated = await tx.order.findUnique({
        where: { id: current.id },
        include: { items: true },
      });
      return OrderMapper.toDomain(updated!);
    });
  }
}
