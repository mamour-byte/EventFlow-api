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
  OrganizerStatus,
  PromoDiscountType,
  TicketTypeStatus,
} from '../../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import {
  EventNotPublishedException,
  TicketTypeUnavailableException,
} from '../../../../../shared/errors/domain.exception';
import { PaymentsService } from '../../../../payments/payments.service';
import { TICKET_INVENTORY_PORT } from '../../ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../../ports/ticket-inventory.port';
import { OrderEntity } from '../../../domain/entities/order.entity';
import { ORDER_REPOSITORY } from '../../../domain/repositories/order.repository';
import type { OrderRepository } from '../../../domain/repositories/order.repository';
import {
  InvalidPromoCodeException,
  OrderPricingService,
} from '../../../domain/services/order-pricing.service';
import { OrderReference } from '../../../domain/value-objects/order-reference.vo';
import { OrderAccessTokenService } from '../../../infrastructure/services/order-access-token.service';
import type { CreateOrderInput, CreateOrderResult } from './create-order.input';

interface PromoWindowLike {
  isActive: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  maxRedemptions: number | null;
  redemptionsCount: number;
}

@Injectable()
export class CreateOrderUseCase {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
    @Inject(TICKET_INVENTORY_PORT)
    private readonly inventory: TicketInventoryPort,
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
        return {
          order: existing,
          accessToken: this.accessTokens.derive(existing.id),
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
          include: { organizer: { select: { status: true } } },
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
          if (tt.status !== TicketTypeStatus.ACTIVE) {
            throw new TicketTypeUnavailableException(
              `Le billet "${tt.name}" n'est pas en vente.`,
              { ticketTypeId: tt.id },
            );
          }
          if (tt.salesStartAt && tt.salesStartAt.getTime() > now.getTime()) {
            throw new TicketTypeUnavailableException(
              `La vente des billets "${tt.name}" n'a pas encore commencé.`,
              { ticketTypeId: tt.id },
            );
          }
          if (tt.salesEndAt && tt.salesEndAt.getTime() < now.getTime()) {
            throw new TicketTypeUnavailableException(
              `La vente des billets "${tt.name}" est terminée.`,
              { ticketTypeId: tt.id },
            );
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

        // Atomic conditional reservation (sorted by ticketTypeId inside adapter).
        await this.inventory.reserveStock(tx, normalizedItems);

        // Optional promo code validation (never trust client amounts).
        let promoSnapshot: {
          id: string;
          code: string;
          discountType: PromoDiscountType;
          discountValue: number;
        } | null = null;
        if (input.promoCode?.trim()) {
          const code = input.promoCode.trim().toUpperCase();
          const promo = await tx.promoCode.findUnique({
            where: { eventId_code: { eventId: input.eventId, code } },
          });
          if (!promo || !this.isPromoUsable(promo, now)) {
            throw new InvalidPromoCodeException();
          }
          promoSnapshot = {
            id: promo.id,
            code: promo.code,
            discountType: promo.discountType,
            discountValue: promo.discountValue,
          };
        }

        const price = this.pricing.priceOrder(pricedLines, promoSnapshot);

        return this.orders.create(tx, {
          id: orderId,
          reference: OrderReference.generate().value,
          eventId: input.eventId,
          promoCodeId: price.promoCodeId,
          buyerName,
          buyerEmail,
          buyerPhone: input.buyerPhone?.trim() || null,
          currency: price.currency,
          subtotalAmount: price.subtotalAmount,
          discountAmount: price.discountAmount,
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
      });
    } catch (error) {
      // Concurrency-safe idempotency fallback:
      // PostgreSQL raises 23505/P2002 only AFTER the concurrent conflicting transaction commits,
      // and the stock reservation in THIS transaction was rolled back.
      if (
        idempotencyKey &&
        (error as { code?: string } | null)?.code === 'P2002'
      ) {
        const concurrent = await this.orders.findByBuyerAndIdempotencyKey(
          buyerEmail,
          idempotencyKey,
        );
        if (concurrent) {
          return {
            order: concurrent,
            accessToken: this.accessTokens.derive(concurrent.id),
            replayed: true,
          };
        }
      }
      throw error;
    }

    // External charge initiation AFTER commit (never holds stock/DB transaction open over network).
    await this.payments.initiatePayment({
      orderId: created.id,
      method: input.method,
    });

    return { order: created, accessToken, replayed: false };
  }

  private isPromoUsable(promo: PromoWindowLike, now: Date): boolean {
    if (!promo.isActive) return false;
    if (promo.startsAt && promo.startsAt.getTime() > now.getTime()) return false;
    if (promo.endsAt && promo.endsAt.getTime() < now.getTime()) return false;
    if (
      promo.maxRedemptions !== null &&
      promo.redemptionsCount >= promo.maxRedemptions
    ) {
      return false;
    }
    return true;
  }
}
