import type { OrderEntity } from '../../domain/entities/order.entity';
import type {
  OrderPaymentSummaryDto,
  OrderResponseDto,
  OrderTicketSummaryDto,
} from '../http/dto/order-response.dto';

export interface OrderPresentationData {
  order: OrderEntity;
  payments: OrderPaymentSummaryDto[];
  tickets: OrderTicketSummaryDto[];
}

export class OrderPresenter {
  static toHttp(
    data: OrderPresentationData,
    options: { accessToken?: string } = {},
  ): OrderResponseDto {
    const { order } = data;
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
      items: order.items.map((item) => ({
        ticketTypeId: item.ticketTypeId,
        ticketName: item.ticketName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        lineTotal: item.lineTotal,
      })),
      payments: data.payments,
      tickets: data.tickets,
      ...(options.accessToken ? { accessToken: options.accessToken } : {}),
    };
  }
}
