import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import { OrderEntity } from '../../../domain/entities/order.entity';
import { ORDER_REPOSITORY } from '../../../domain/repositories/order.repository';
import type { OrderRepository } from '../../../domain/repositories/order.repository';
import {
  OrderAccessDeniedException,
  OrderNotFoundException,
} from '../../../domain/exceptions/order-not-found.exception';
import { canAccessOrder } from '../../order-access.util';
import type { OrderAccessUser } from '../../order-access.util';
import { OrderAccessTokenService } from '../../../infrastructure/services/order-access-token.service';
import type { OrderPresentationData } from '../../../presentation/presenters/order.presenter';

@Injectable()
export class GetOrderUseCase {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
    private readonly accessTokens: OrderAccessTokenService,
  ) {}

  async execute(
    reference: string,
    accessToken: string | undefined,
    user?: OrderAccessUser | null,
  ): Promise<OrderPresentationData> {
    const raw = await this.prisma.order.findUnique({
      where: { reference },
      select: {
        id: true,
        userId: true,
        buyerEmail: true,
        accessTokenHash: true,
      },
    });
    if (!raw) {
      throw new OrderNotFoundException(reference);
    }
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
    return this.getViewById(raw.id);
  }

  async assertOwnershipAndGetEntity(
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
    if (!raw) {
      throw new OrderNotFoundException(reference);
    }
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
    const entity = await this.orders.findById(raw.id);
    if (!entity) throw new OrderNotFoundException(reference);
    return entity;
  }

  async getViewById(orderId: string): Promise<OrderPresentationData> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new OrderNotFoundException(orderId);

    const [payments, tickets] = await Promise.all([
      this.prisma.payment.findMany({
        where: { orderId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          method: true,
          amount: true,
          currency: true,
          providerTransactionId: true,
          checkoutUrl: true,
          instructions: true,
          createdAt: true,
        },
      }),
      this.prisma.ticket.findMany({
        where: { orderItem: { orderId } },
        orderBy: { publicCode: 'asc' },
        select: {
          publicCode: true,
          status: true,
          orderItem: { select: { ticketName: true } },
        },
      }),
    ]);

    return {
      order,
      payments: payments.map((p) => ({
        id: p.id,
        status: p.status,
        method: p.method,
        amount: p.amount,
        currency: p.currency,
        providerTransactionId: p.providerTransactionId,
        checkoutUrl: p.checkoutUrl,
        instructions: p.instructions,
        createdAt: p.createdAt.toISOString(),
      })),
      tickets: tickets.map((t) => ({
        publicCode: t.publicCode,
        status: t.status,
        ticketName: t.orderItem.ticketName,
      })),
    };
  }
}
