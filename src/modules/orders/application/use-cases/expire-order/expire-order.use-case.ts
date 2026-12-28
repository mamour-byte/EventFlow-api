import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '../../../../../generated/prisma/client.js';
import {
  OrderStatus,
  PaymentStatus,
} from '../../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../../../infrastructure/queue/outbox.service';
import { ORDER_EXPIRED_EVENT } from '../../../../../shared/events/outbox-event-types';
import { withAdvisoryXactLock } from '../../../../../shared/utils/advisory-lock.util';
import { PaymentsService } from '../../../../payments/payments.service';
import { TICKET_INVENTORY_PORT } from '../../ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../../ports/ticket-inventory.port';
import { PROMO_CODE_INVENTORY_PORT } from '../../ports/promo-code-inventory.port';
import type { PromoCodeInventoryPort } from '../../ports/promo-code-inventory.port';

const ADVISORY_LOCK_KEY = 'eventflow:orders-expiration-sweeper';

@Injectable()
export class ExpireOrderUseCase {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TICKET_INVENTORY_PORT)
    private readonly inventory: TicketInventoryPort,
    @Inject(PROMO_CODE_INVENTORY_PORT)
    private readonly promoInventory: PromoCodeInventoryPort,
    private readonly payments: PaymentsService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Expires PENDING_PAYMENT orders whose expiresAt <= now.
   * - Uses pg_try_advisory_xact_lock inside a DB transaction (never session locks on pooled connections).
   * - Only touches the database inside the lock (no network calls).
   * - Locks each Order FOR UPDATE to serialize with concurrent webhook / cancel transactions.
   */
  async execute(
    now: Date = new Date(),
    batchSize = 100,
  ): Promise<{ expiredCount: number; executed: boolean }> {
    const outcome = await withAdvisoryXactLock(
      this.prisma,
      ADVISORY_LOCK_KEY,
      async (tx) => {
        const candidates = await tx.order.findMany({
          where: {
            status: OrderStatus.PENDING_PAYMENT,
            expiresAt: { lte: now },
          },
          orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
          take: batchSize,
          select: { id: true },
        });

        let expiredCount = 0;
        for (const candidate of candidates) {
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "Order" WHERE "id" = ${candidate.id}::uuid FOR UPDATE
          `);
          const order = await tx.order.findUnique({
            where: { id: candidate.id },
            include: { items: true },
          });
          if (
            !order ||
            order.status !== OrderStatus.PENDING_PAYMENT ||
            order.expiresAt.getTime() > now.getTime()
          ) {
            continue;
          }

          const transitioned = await tx.order.updateMany({
            where: { id: order.id, status: OrderStatus.PENDING_PAYMENT },
            data: { status: OrderStatus.EXPIRED },
          });
          if (transitioned.count !== 1) {
            continue;
          }

          await this.inventory.releaseReservation(
            tx,
            order.items.map((item) => ({
              ticketTypeId: item.ticketTypeId,
              quantity: item.quantity,
            })),
          );
          await this.payments.expireOpenPayments(
            tx,
            order.id,
            PaymentStatus.EXPIRED,
          );
          if (order.promoCodeId) {
            await this.promoInventory.releaseRedemption(tx, order.promoCodeId);
          }
          await this.outbox.enqueue(tx, {
            type: ORDER_EXPIRED_EVENT,
            aggregateType: 'Order',
            aggregateId: order.id,
            payload: { orderId: order.id, reference: order.reference },
            deduplicationKey: `order.expired:${order.id}`,
          });
          expiredCount++;
        }

        return expiredCount;
      },
    );

    return {
      expiredCount: outcome.locked ? outcome.result : 0,
      executed: outcome.locked,
    };
  }
}
