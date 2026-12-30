import type { TransactionContext } from '../../../../infrastructure/database/prisma.service';
import type { OrderEntity } from '../entities/order.entity';

export const ORDER_REPOSITORY = Symbol('ORDER_REPOSITORY');

export interface CreateOrderItemRecord {
  ticketTypeId: string;
  ticketName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface CreateOrderRecordInput {
  id: string;
  reference: string;
  eventId: string;
  userId?: string | null;
  promoCodeId?: string | null;
  buyerName: string;
  buyerEmail: string;
  buyerPhone?: string | null;
  currency: string;
  subtotalAmount: number;
  discountAmount: number;
  commissionAmount?: number;
  feeAmount: number;
  totalAmount: number;
  idempotencyKey?: string | null;
  accessTokenHash: string;
  expiresAt: Date;
  items: CreateOrderItemRecord[];
}

export interface OrderRepository {
  findById(id: string, tx?: TransactionContext): Promise<OrderEntity | null>;
  findByReference(
    reference: string,
    tx?: TransactionContext,
  ): Promise<OrderEntity | null>;
  findByBuyerAndIdempotencyKey(
    buyerEmail: string,
    idempotencyKey: string,
  ): Promise<OrderEntity | null>;
  create(
    tx: TransactionContext,
    input: CreateOrderRecordInput,
  ): Promise<OrderEntity>;
}
