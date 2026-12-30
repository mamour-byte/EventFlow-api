import type { OrderEntity } from '../../domain/entities/order.entity';
import type { MyOrderSummaryDto } from '../http/dto/my-orders.dto';

/**
 * Strict presenter for /me/orders: explicitly selects non-secret fields from
 * the domain entity (never spreads Prisma rows, so accessTokenHash can never leak).
 */
export class MyOrderSummaryPresenter {
  static toHttp(order: OrderEntity): MyOrderSummaryDto {
    return {
      reference: order.reference,
      status: order.status,
      eventId: order.eventId,
      buyerName: order.buyerName,
      buyerEmail: order.buyerEmail,
      currency: order.currency,
      subtotalAmount: order.subtotalAmount,
      discountAmount: order.discountAmount,
      commissionAmount: order.commissionAmount,
      feeAmount: order.feeAmount,
      totalAmount: order.totalAmount,
      expiresAt: order.expiresAt.toISOString(),
      paidAt: order.paidAt ? order.paidAt.toISOString() : null,
      cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
      createdAt: order.createdAt.toISOString(),
    };
  }
}
