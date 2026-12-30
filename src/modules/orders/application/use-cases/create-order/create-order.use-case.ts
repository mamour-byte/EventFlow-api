import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getAppOptions } from '../../../../../config/app.config';
import type { Env } from '../../../../../config/env.validation';
import {
  EventStatus,
  EventVisibility,
  OrganizerStatus,
  OrderStatus,
  TicketTypeStatus,
} from '../../../../../generated/prisma/client.js';
import type {
  PaymentMethod,
  PromoDiscountType,
} from '../../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import {
  EventNotPublishedException,
  TicketTypeUnavailableException,
} from '../../../../../shared/errors/domain.exception';
import { PaymentsService } from '../../../../payments/payments.service';
import {
  EventAlreadyEndedException,
  EventNotPublicException,
  PromoCodeUnavailableException,
  TicketSalesEndedException,
  TicketSalesNotStartedException,
} from '../../../domain/exceptions/order-sale.exception';
import { TICKET_INVENTORY_PORT } from '../../ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../../ports/ticket-inventory.port';
import {
  PROMO_CODE_INVENTORY_PORT,
} from '../../ports/promo-code-inventory.port';
import type { PromoCodeInventoryPort } from '../../ports/promo-code-inventory.port';
import { OrderEntity } from '../../../domain/entities/order.entity';
import { ORDER_REPOSITORY } from '../../../domain/repositories/order.repository';
import type { OrderRepository } from '../../../domain/repositories/order.repository';
import { OrderPricingService } from '../../../domain/services/order-pricing.service';
import { OrderReference } from '../../../domain/value-objects/order-reference.vo';
import { OrderAccessTokenService } from '../../../infrastructure/services/order-access-token.service';
import type { CreateOrderInput, CreateOrderResult } from './create-order.input';

@Injectable()
export class CreateOrderUseCase {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
    @Inject(TICKET_INVENTORY_PORT)
    private readonly inventory: TicketInventoryPort,
    @Inject(PROMO_CODE_INVENTORY_PORT)
    private readonly promoInventory: PromoCodeInventoryPort,
    private readonly pricing: OrderPricingService,
    private readonly accessTokens: OrderAccessTokenService,
    private readonly payments: PaymentsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async execute(input: CreateOrderInput): Promise<CreateOrderResult> {
    const buyerEmail = input.buyerEmail.trim().toLowerCase();
    const buyerName = input.buyerName.trim();
    const idempotencyKey = input.idempotencyKey?.trim() || undefined;

    const grouped = new Map<string, number>();
    for (const item of input.items) {
      grouped.set(
        item.ticketTypeId,
        (grouped.get(item.ticketTypeId) ?? 0) + item.quantity,
      );
    }
    const normalizedItems = [...grouped.entries()].map(
      ([ticketTypeId, quantity]) => ({ ticketTypeId, quantity }),
    );

    // Fast-path idempotent replay (same normalized email + Idempotency-Key).
    if (idempotencyKey) {
      const existing = await this.orders.findByBuyerAndIdempotencyKey(
        buyerEmail,
        idempotencyKey,
      );
      if (existing) {
        const order = await this.ensureZeroAmountCompleted(existing, input.method);
        return {
          order,
          accessToken: this.accessTokens.derive(order.id),
          replayed: true,
        };
      }
    }

    const orderId = randomUUID();
    const accessToken = this.accessTokens.derive(orderId);
    const accessTokenHash = this.accessTokens.hash(accessToken);
    const expirationMinutes = getAppOptions(
      this.config,
    ).orderExpirationMinutes;
    const now = new Date();

    let created: OrderEntity;
    try {
      created = await this.prisma.withTransaction(async (tx) => {
        const event = await tx.event.findUnique({
          where: { id: input.eventId },
          include: {
            organizer: {
              select: { status: true, commissionRateBps: true },
            },
          },
        });
        if (!event) {
          throw new NotFoundException({
            code: 'EVENT_NOT_FOUND',
            message: 'Événement introuvable.',
          });
        }
        if (
          event.status !== EventStatus.PUBLISHED ||
          event.organizer.status !== OrganizerStatus.ACTIVE
        ) {
          throw new EventNotPublishedException();
        }
        if (event.visibility === EventVisibility.PRIVATE) {
          throw new EventNotPublicException();
        }
        if (event.endsAt.getTime() <= now.getTime()) {
          throw new EventAlreadyEndedException();
        }

        const ticketTypeIds = normalizedItems.map((i) => i.ticketTypeId);
        const ticketTypes = await tx.ticketType.findMany({
          where: { id: { in: ticketTypeIds }, eventId: input.eventId },
        });
        if (ticketTypes.length !== ticketTypeIds.length) {
          throw new TicketTypeUnavailableException(
            "Un ou plusieurs types de billets n'appartiennent pas à cet événement.",
          );
        }

        const ttById = new Map(ticketTypes.map((tt) => [tt.id, tt]));
        const pricedLines = normalizedItems.map((item) => {
          const tt = ttById.get(item.ticketTypeId)!;
          // SOLD_OUT is allowed through to reserveStock so stock races return INSUFFICIENT_STOCK
          // and concurrent releases of reservations can still be used.
          if (
            tt.status !== TicketTypeStatus.ACTIVE &&
            tt.status !== TicketTypeStatus.SOLD_OUT
          ) {
            throw new TicketTypeUnavailableException(
              `Le billet "${tt.name}" n'est pas en vente.`,
              { ticketTypeId: tt.id },
            );
          }
          if (tt.salesStartAt && tt.salesStartAt.getTime() > now.getTime()) {
            throw new TicketSalesNotStartedException(tt.id, tt.name);
          }
          if (tt.salesEndAt && tt.salesEndAt.getTime() <= now.getTime()) {
            throw new TicketSalesEndedException(tt.id, tt.name);
          }
          if (
            item.quantity < tt.minPerOrder ||
            item.quantity > tt.maxPerOrder
          ) {
            throw new BadRequestException({
              code: 'QUANTITY_OUT_OF_RANGE',
              message: `Quantité invalide pour "${tt.name}" (min ${tt.minPerOrder}, max ${tt.maxPerOrder}).`,
            });
          }
          return {
            ticketTypeId: tt.id,
            ticketName: tt.name,
            unitPrice: tt.price,
            quantity: item.quantity,
            currency: tt.currency,
          };
        });

        // Lock order discipline: Order (if any) -> TicketType (sorted) -> PromoCode.
        await this.inventory.reserveStock(tx, normalizedItems);

        let promoSnapshot: {
          id: string;
          code: string;
          discountType: PromoDiscountType;
          discountValue: number;
        } | null = null;
        if (input.promoCode?.trim()) {
          const code = input.promoCode.trim().toUpperCase();
          const reserved = await this.promoInventory.reserveRedemption(tx, {
            eventId: input.eventId,
            code,
            now,
          });
          if (!reserved) {
            throw new PromoCodeUnavailableException();
          }
          promoSnapshot = reserved;
        }

        const price = this.pricing.priceOrder(
          pricedLines,
          promoSnapshot,
          event.organizer.commissionRateBps,
        );

        return this.orders.create(tx, {
          id: orderId,
          reference: OrderReference.generate().value,
          eventId: input.eventId,
          userId: input.userId ?? null,
          promoCodeId: price.promoCodeId,
          buyerName,
          buyerEmail,
          buyerPhone: input.buyerPhone?.trim() || null,
          currency: price.currency,
          subtotalAmount: price.subtotalAmount,
          discountAmount: price.discountAmount,
          commissionAmount: price.commissionAmount,
          feeAmount: price.feeAmount,
          totalAmount: price.totalAmount,
          idempotencyKey: idempotencyKey ?? null,
          accessTokenHash,
          expiresAt: new Date(now.getTime() + expirationMinutes * 60_000),
          items: pricedLines.map((line) => ({
            ticketTypeId: line.ticketTypeId,
            ticketName: line.ticketName,
            unitPrice: line.unitPrice,
            quantity: line.quantity,
            lineTotal: line.unitPrice * line.quantity,
          })),
        });
      }, { timeoutMs: 30_000, maxWaitMs: 30_000 });
    } catch (error) {
      // Concurrency-safe idempotency fallback:
      // PostgreSQL raises 23505/P2002 only AFTER the concurrent conflicting transaction commits,
      // and the stock reservation in THIS transaction was rolled back.
      const errCode = (error as { code?: string } | null)?.code;
      const metaCode = (error as { meta?: { code?: string } } | null)?.meta?.code;
      if (
        idempotencyKey &&
        (errCode === 'P2002' || errCode === '23505' || metaCode === '23505')
      ) {
        const concurrent = await this.orders.findByBuyerAndIdempotencyKey(
          buyerEmail,
          idempotencyKey,
        );
        if (concurrent) {
          const order = await this.ensureZeroAmountCompleted(
            concurrent,
            input.method,
          );
          return {
            order,
            accessToken: this.accessTokens.derive(order.id),
            replayed: true,
          };
        }
      }
      throw error;
    }

    // External charge initiation AFTER commit (never holds stock/DB transaction open over network).
    const order = await this.startPaymentAfterCommit(created, input.method);

    return { order, accessToken, replayed: false };
  }

  private async startPaymentAfterCommit(
    created: OrderEntity,
    method: PaymentMethod,
  ): Promise<OrderEntity> {
    if (created.totalAmount === 0) {
      await this.payments.completeZeroAmountOrder({
        orderId: created.id,
        method,
      });
      return (await this.orders.findById(created.id)) ?? created;
    }
    await this.payments.initiatePayment({
      orderId: created.id,
      method,
    });
    return created;
  }

  private async ensureZeroAmountCompleted(
    order: OrderEntity,
    method: PaymentMethod,
  ): Promise<OrderEntity> {
    if (
      order.totalAmount === 0 &&
      (order.status === OrderStatus.PENDING_PAYMENT ||
        order.status === OrderStatus.PAID)
    ) {
      // Idempotent in DB when already PAID; drains Outbox synchronously with the fake
      // driver so concurrent replays always observe the issued tickets.
      await this.payments.completeZeroAmountOrder({
        orderId: order.id,
        method,
      });
      return (await this.orders.findById(order.id)) ?? order;
    }
    return order;
  }
}
