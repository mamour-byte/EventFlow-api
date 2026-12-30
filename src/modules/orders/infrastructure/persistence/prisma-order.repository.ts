import { Injectable } from '@nestjs/common';
import { OrderStatus } from '../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import type { TransactionContext } from '../../../../infrastructure/database/prisma.service';
import { OrderEntity } from '../../domain/entities/order.entity';
import type {
  CreateOrderRecordInput,
  OrderRepository,
} from '../../domain/repositories/order.repository';
import { OrderMapper } from './order.mapper';

@Injectable()
export class PrismaOrderRepository implements OrderRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findById(
    id: string,
    tx?: TransactionContext,
  ): Promise<OrderEntity | null> {
    const client = tx ?? this.prisma;
    const row = await client.order.findUnique({
      where: { id },
      include: { items: true },
    });
    return row ? OrderMapper.toDomain(row) : null;
  }

  async findByReference(
    reference: string,
    tx?: TransactionContext,
  ): Promise<OrderEntity | null> {
    const client = tx ?? this.prisma;
    const row = await client.order.findUnique({
      where: { reference },
      include: { items: true },
    });
    return row ? OrderMapper.toDomain(row) : null;
  }

  async findByBuyerAndIdempotencyKey(
    buyerEmail: string,
    idempotencyKey: string,
  ): Promise<OrderEntity | null> {
    // Postgres expression index handles case-insensitivity; app also lowercases.
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Order"
      WHERE lower("buyerEmail") = lower(${buyerEmail})
        AND "idempotencyKey" = ${idempotencyKey}
      LIMIT 1
    `;
    if (!rows[0]) return null;
    return this.findById(rows[0].id);
  }

  async create(
    tx: TransactionContext,
    input: CreateOrderRecordInput,
  ): Promise<OrderEntity> {
    const row = await tx.order.create({
      data: {
        id: input.id,
        reference: input.reference,
        eventId: input.eventId,
        userId: input.userId ?? null,
        promoCodeId: input.promoCodeId ?? null,
        buyerName: input.buyerName,
        buyerEmail: input.buyerEmail,
        buyerPhone: input.buyerPhone ?? null,
        status: OrderStatus.PENDING_PAYMENT,
        currency: input.currency,
        subtotalAmount: input.subtotalAmount,
        discountAmount: input.discountAmount,
        commissionAmount: input.commissionAmount ?? 0,
        feeAmount: input.feeAmount,
        totalAmount: input.totalAmount,
        idempotencyKey: input.idempotencyKey ?? null,
        accessTokenHash: input.accessTokenHash,
        expiresAt: input.expiresAt,
        items: {
          create: input.items.map((item) => ({
            ticketTypeId: item.ticketTypeId,
            ticketName: item.ticketName,
            unitPrice: item.unitPrice,
            quantity: item.quantity,
            lineTotal: item.lineTotal,
          })),
        },
      },
      include: { items: true },
    });
    return OrderMapper.toDomain(row);
  }
}
