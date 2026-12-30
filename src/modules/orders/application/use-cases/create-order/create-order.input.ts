import type { PaymentMethod } from '../../../../../generated/prisma/client.js';
import type { OrderEntity } from '../../../domain/entities/order.entity';

export interface CreateOrderItemInput {
  ticketTypeId: string;
  quantity: number;
}

export interface CreateOrderInput {
  /** Set from the authenticated session only, never from request body. */
  userId?: string | null;
  eventId: string;
  items: CreateOrderItemInput[];
  buyerName: string;
  buyerEmail: string;
  buyerPhone?: string;
  method: PaymentMethod;
  promoCode?: string;
  idempotencyKey?: string;
}

export interface CreateOrderResult {
  order: OrderEntity;
  accessToken: string;
  replayed: boolean;
}
