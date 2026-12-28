import { Prisma } from '../../../../generated/prisma/client.js';
import { OrderEntity } from '../../domain/entities/order.entity';

type OrderWithItems = Prisma.OrderGetPayload<{ include: { items: true } }>;

export class OrderMapper {
  static toDomain(raw: OrderWithItems): OrderEntity {
    return new OrderEntity({
      id: raw.id,
      reference: raw.reference,
      eventId: raw.eventId,
      buyerName: raw.buyerName,
      buyerEmail: raw.buyerEmail,
      buyerPhone: raw.buyerPhone,
      status: raw.status,
      currency: raw.currency,
      subtotalAmount: raw.subtotalAmount,
      discountAmount: raw.discountAmount,
      commissionAmount: raw.commissionAmount,
      feeAmount: raw.feeAmount,
      totalAmount: raw.totalAmount,
      idempotencyKey: raw.idempotencyKey,
      expiresAt: raw.expiresAt,
      paidAt: raw.paidAt,
      cancelledAt: raw.cancelledAt,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      items: raw.items.map((item) => ({
        id: item.id,
        ticketTypeId: item.ticketTypeId,
        ticketName: item.ticketName,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        lineTotal: item.lineTotal,
      })),
    });
  }
}
