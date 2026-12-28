import { OrderStatus } from '../../../../generated/prisma/client.js';

export interface OrderItemSnapshot {
  id: string;
  ticketTypeId: string;
  ticketName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface OrderEntityProps {
  id: string;
  reference: string;
  eventId: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string | null;
  status: OrderStatus;
  currency: string;
  subtotalAmount: number;
  discountAmount: number;
  commissionAmount: number;
  feeAmount: number;
  totalAmount: number;
  idempotencyKey: string | null;
  expiresAt: Date;
  paidAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  items: OrderItemSnapshot[];
}

/**
 * Domain representation of an Order. Never contains accessTokenHash or secrets.
 */
export class OrderEntity {
  readonly id: string;
  readonly reference: string;
  readonly eventId: string;
  readonly buyerName: string;
  readonly buyerEmail: string;
  readonly buyerPhone: string | null;
  readonly status: OrderStatus;
  readonly currency: string;
  readonly subtotalAmount: number;
  readonly discountAmount: number;
  readonly commissionAmount: number;
  readonly feeAmount: number;
  readonly totalAmount: number;
  readonly idempotencyKey: string | null;
  readonly expiresAt: Date;
  readonly paidAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly items: OrderItemSnapshot[];

  constructor(props: OrderEntityProps) {
    Object.assign(this, props);
  }

  isExpired(now: Date = new Date()): boolean {
    return this.expiresAt.getTime() <= now.getTime();
  }

  canBeCancelled(): boolean {
    return this.status === OrderStatus.PENDING_PAYMENT;
  }

  canBePaid(now: Date = new Date()): boolean {
    return this.status === OrderStatus.PENDING_PAYMENT && !this.isExpired(now);
  }

  getStockItems(): Array<{ ticketTypeId: string; quantity: number }> {
    return this.items.map((item) => ({
      ticketTypeId: item.ticketTypeId,
      quantity: item.quantity,
    }));
  }
}
