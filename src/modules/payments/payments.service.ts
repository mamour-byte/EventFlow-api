import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RefundStatus,
  WebhookStatus,
} from '../../generated/prisma/client.js';
import type { Payment } from '../../generated/prisma/client.js';
import { getPaymentOptions } from '../../config/payment.config';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionContext } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/queue/outbox.service';
import { PAYMENT_GATEWAY } from '../../infrastructure/payment/payment-gateway.port';
import type {
  PaymentGateway,
  ProviderTransactionDetails,
} from '../../infrastructure/payment/payment-gateway.port';
import { PaymentProviderException } from '../../infrastructure/payment/payment-gateway.port';
import { TICKET_INVENTORY_PORT } from '../orders/application/ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../orders/application/ports/ticket-inventory.port';
import {
  ORDER_EXPIRED_EVENT,
  ORDER_PAID_EVENT,
} from '../../shared/events/outbox-event-types';
import {
  safeEqualSecret,
} from '../../shared/utils/crypto.util';

export const LATE_PAYMENT_REFUND_REASON = 'LATE_PAYMENT_OUT_OF_STOCK';

export const bictorysWebhookSchema = z.looseObject({
  id: z.string().min(1),
  status: z.string().min(1),
  amount: z.union([z.number(), z.string()]).optional(),
  currency: z.string().optional(),
  paymentReference: z.string().nullish(),
  merchantReference: z.string().nullish(),
  type: z.string().optional(),
});

type BictorysWebhookPayload = z.infer<typeof bictorysWebhookSchema>;

export interface InitiatePaymentInput {
  orderId: string;
  method: PaymentMethod;
}

export interface WebhookHandleResult {
  received: boolean;
  duplicate?: boolean;
  retryScheduled?: boolean;
  outcome?: string;
}

interface ApplyResult {
  outcome: string;
  orderId?: string;
  orderStatus?: OrderStatus;
  credited?: boolean;
}

class LatePaymentOutOfStockRollback extends Error {
  constructor(
    readonly orderId: string,
    readonly paymentId: string,
    readonly webhookEventId: string | null,
    readonly providerTransactionId: string,
    readonly amount: number,
    readonly currency: string,
  ) {
    super('Late payment cannot acquire stock; rollback to refund');
    this.name = 'LatePaymentOutOfStockRollback';
  }
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(TICKET_INVENTORY_PORT) private readonly inventory: TicketInventoryPort,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Initiates a Mobile Money charge for a PENDING_PAYMENT order.
   * - TX 1 (short): lock Order, supersede previous open payments, create Payment INITIATED row.
   * - Network call to gateway OUTSIDE any transaction / lock.
   * - Persist providerTransactionId and checkoutUrl afterwards.
   */
  async initiatePayment(input: InitiatePaymentInput): Promise<Payment> {
    const prepared = await this.prisma.withTransaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "Order" WHERE "id" = ${input.orderId}::uuid FOR UPDATE
      `);
      const order = await tx.order.findUnique({
        where: { id: input.orderId },
        include: { items: true },
      });
      if (!order) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Commande introuvable.',
        });
      }
      if (order.status !== OrderStatus.PENDING_PAYMENT) {
        throw new ConflictException({
          code:
            order.status === OrderStatus.PAID
              ? 'ORDER_ALREADY_PAID'
              : 'ORDER_NOT_PAYABLE',
          message: `Cette commande n'est plus payable (statut: ${order.status}).`,
        });
      }
      if (order.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException({
          code: 'ORDER_EXPIRED',
          message: 'Le délai de paiement de cette commande est dépassé.',
        });
      }

      await this.expireOpenPayments(tx, order.id, PaymentStatus.EXPIRED);

      const payment = await tx.payment.create({
        data: {
          orderId: order.id,
          provider: 'BICTORYS',
          method: input.method,
          status: PaymentStatus.INITIATED,
          amount: order.totalAmount,
          currency: order.currency,
          idempotencyKey: randomUUID(),
        },
      });

      return { order, payment };
    });

    try {
      // External HTTP call — NEVER inside a DB transaction.
      const charge = await this.gateway.createCharge({
        paymentId: prepared.payment.id,
        amount: prepared.payment.amount,
        currency: prepared.payment.currency,
        method: input.method,
        orderReference: prepared.order.reference,
        orderItems: prepared.order.items.map((item) => ({
          name: item.ticketName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
        customer: {
          name: prepared.order.buyerName,
          email: prepared.order.buyerEmail,
          phone: prepared.order.buyerPhone,
        },
      });

      return await this.prisma.payment.update({
        where: { id: prepared.payment.id },
        data: {
          providerTransactionId: charge.providerTransactionId,
          providerReference: charge.providerTransactionId,
          checkoutUrl: charge.checkoutUrl,
          instructions:
            charge.instructions ??
            (charge.qrCode ? 'Scannez le QR code pour finaliser le paiement.' : null),
          status: PaymentStatus.PENDING,
          // Deliberately never persist raw payload (202 responses may include sensitive opToken)
          providerMetadata: charge.qrCode ? { qrCode: charge.qrCode } : undefined,
        },
      });
    } catch (error) {
      const message = (
        error instanceof Error ? error.message : 'Erreur inconnue'
      ).slice(0, 500);
      await this.prisma.payment.updateMany({
        where: { id: prepared.payment.id, status: PaymentStatus.INITIATED },
        data: {
          status: PaymentStatus.FAILED,
          failureCode:
            error instanceof PaymentProviderException
              ? error.code
              : 'CHARGE_INIT_FAILED',
          failureMessage: message,
        },
      });
      throw error;
    }
  }

  async findLatestPayment(orderId: string): Promise<Payment | null> {
    return this.prisma.payment.findFirst({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOpenPayment(orderId: string): Promise<Payment | null> {
    return this.prisma.payment.findFirst({
      where: {
        orderId,
        status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async expireOpenPayments(
    tx: TransactionContext,
    orderId: string,
    targetStatus: typeof PaymentStatus.EXPIRED | typeof PaymentStatus.CANCELLED,
    excludePaymentId?: string,
  ): Promise<void> {
    await tx.payment.updateMany({
      where: {
        orderId,
        status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING] },
        ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}),
      },
      data: { status: targetStatus },
    });
  }

  /**
   * Entry point for Bictorys HTTP webhooks (and fake simulator).
   * 1. Constant-time check of X-Secret-Key.
   * 2. Idempotent persistence via createMany(skipDuplicates).
   * 3. Delegates to processWebhookEvent (never credits from payload alone).
   */
  async handleBictorysWebhook(
    rawSecret: string | undefined,
    rawBody: unknown,
  ): Promise<WebhookHandleResult> {
    const paymentOptions = getPaymentOptions(this.config);
    if (
      !rawSecret ||
      !safeEqualSecret(rawSecret, paymentOptions.bictoryWebhookSecret)
    ) {
      throw new UnauthorizedException({
        code: 'INVALID_WEBHOOK_SECRET',
        message: 'En-tête X-Secret-Key invalide.',
      });
    }

    const parsed = bictorysWebhookSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_WEBHOOK_PAYLOAD',
        message: 'Payload de webhook Bictorys invalide (id et status requis).',
      });
    }

    const payload = parsed.data;
    const externalEventId = this.externalEventIdFor(payload);

    await this.prisma.webhookEvent.createMany({
      data: [
        {
          provider: 'BICTORYS',
          externalEventId,
          eventType: payload.type ?? 'payment',
          payload: rawBody as Prisma.InputJsonValue,
          secretVerified: true,
          status: WebhookStatus.RECEIVED,
        },
      ],
      skipDuplicates: true,
    });

    const event = await this.prisma.webhookEvent.findUnique({
      where: {
        provider_externalEventId: {
          provider: 'BICTORYS',
          externalEventId,
        },
      },
    });

    if (!event || event.status === WebhookStatus.PROCESSED) {
      return { received: true, duplicate: true, outcome: 'PROCESSED' };
    }

    return this.processWebhookEvent(event.id);
  }

  /**
   * Verifies the transaction server-to-server via PaymentGateway.getTransaction (outside DB TX),
   * then applies state transitions atomically while holding a FOR UPDATE lock on the Order row.
   */
  async processWebhookEvent(webhookEventId: string): Promise<WebhookHandleResult> {
    const event = await this.prisma.webhookEvent.findUnique({
      where: { id: webhookEventId },
    });
    if (!event) return { received: true, duplicate: true };
    if (event.status === WebhookStatus.PROCESSED) {
      return { received: true, duplicate: true, outcome: 'PROCESSED' };
    }
    if (!event.secretVerified) {
      await this.prisma.webhookEvent.updateMany({
        where: { id: event.id },
        data: {
          status: WebhookStatus.FAILED,
          processingError: 'Webhook non vérifié (secret invalide)',
          nextRetryAt: null,
        },
      });
      return { received: false, outcome: 'UNVERIFIED' };
    }

    const rawPayload = (event.payload ?? {}) as Record<string, unknown>;
    const payloadTxId =
      typeof rawPayload.id === 'string' ? rawPayload.id : undefined;
    const payloadMerchantRef =
      typeof rawPayload.merchantReference === 'string'
        ? rawPayload.merchantReference
        : undefined;

    let payment = payloadTxId
      ? await this.prisma.payment.findUnique({
          where: { providerTransactionId: payloadTxId },
        })
      : null;

    if (!payment && payloadMerchantRef) {
      payment = await this.prisma.payment.findUnique({
        where: { id: payloadMerchantRef },
      });
    }

    const txIdToVerify = payment?.providerTransactionId ?? payloadTxId;
    if (!txIdToVerify) {
      await this.prisma.webhookEvent.updateMany({
        where: { id: event.id, status: { not: WebhookStatus.PROCESSED } },
        data: {
          status: WebhookStatus.FAILED,
          processingError: 'Identifiant de transaction absent du webhook',
          nextRetryAt: null,
        },
      });
      return { received: true, outcome: 'NO_TRANSACTION_ID' };
    }

    let details: ProviderTransactionDetails;
    try {
      // Server-to-server verification OUTSIDE any transaction.
      details = await this.gateway.getTransaction(txIdToVerify);
    } catch (error) {
      return this.scheduleWebhookRetry(event.id, event.attempts, error);
    }

    if (!payment && details.merchantReference) {
      payment = await this.prisma.payment.findUnique({
        where: { id: details.merchantReference },
      });
    }
    if (!payment) {
      await this.prisma.webhookEvent.updateMany({
        where: { id: event.id, status: { not: WebhookStatus.PROCESSED } },
        data: {
          status: WebhookStatus.PROCESSED,
          processedAt: new Date(),
          processingError:
            'Aucune commande/paiement local ne correspond à cette transaction',
        },
      });
      return { received: true, outcome: 'PAYMENT_NOT_FOUND' };
    }

    try {
      const result = await this.applyVerifiedTransaction({
        webhookEventId: event.id,
        paymentId: payment.id,
        details,
      });
      return {
        received: true,
        outcome: result.outcome,
      };
    } catch (error) {
      if (error instanceof LatePaymentOutOfStockRollback) {
        const refundResult = await this.handleLatePaymentOutOfStock(error);
        return { received: true, outcome: refundResult.outcome };
      }
      return this.scheduleWebhookRetry(event.id, event.attempts, error);
    }
  }

  /**
   * Reconciliation of an open Payment from the provider API (used by cron job or ops).
   */
  async reconcilePayment(paymentId: string): Promise<boolean> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment || !payment.providerTransactionId) return false;
    if (
      payment.status === PaymentStatus.SUCCEEDED ||
      payment.status === PaymentStatus.REFUNDED
    ) {
      // Already final; nothing to reconcile on payment side (order handled by webhook).
      return false;
    }

    let details: ProviderTransactionDetails;
    try {
      details = await this.gateway.getTransaction(payment.providerTransactionId);
    } catch {
      return false;
    }

    const externalEventId = `bictorys:reconcile:${details.transactionId}:${details.status}`;
    await this.prisma.webhookEvent.createMany({
      data: [
        {
          provider: 'BICTORYS',
          externalEventId,
          eventType: 'reconciliation',
          payload: details.raw as Prisma.InputJsonValue,
          secretVerified: true,
          apiVerified: false,
          status: WebhookStatus.RECEIVED,
          paymentId: payment.id,
        },
      ],
      skipDuplicates: true,
    });

    const event = await this.prisma.webhookEvent.findUnique({
      where: {
        provider_externalEventId: { provider: 'BICTORYS', externalEventId },
      },
    });
    if (!event || event.status === WebhookStatus.PROCESSED) return false;

    await this.processWebhookEvent(event.id);
    return true;
  }

  private async applyVerifiedTransaction(params: {
    webhookEventId: string | null;
    paymentId: string;
    details: ProviderTransactionDetails;
  }): Promise<ApplyResult> {
    const { webhookEventId, paymentId, details } = params;
    const orderIdForLookup = await this.resolveOrderIdForPayment(paymentId);
    if (!orderIdForLookup) {
      return { outcome: 'PAYMENT_NOT_FOUND' };
    }

    try {
      return await this.prisma.withTransaction(
        async (tx) => {
          // Lock order row FIRST everywhere to serialize payment/cancel/expire races.
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "Order" WHERE "id" = ${orderIdForLookup}::uuid FOR UPDATE
          `);

          if (webhookEventId) {
            const freshEvent = await tx.webhookEvent.findUnique({
              where: { id: webhookEventId },
            });
            if (freshEvent?.status === WebhookStatus.PROCESSED) {
              return {
                outcome: 'PROCESSED',
                orderId: orderIdForLookup,
              };
            }
          }

          const order = await tx.order.findUnique({
            where: { id: orderIdForLookup },
            include: { items: true },
          });
          const payment = await tx.payment.findUnique({
            where: { id: paymentId },
          });

          if (!order || !payment) {
            await this.markWebhookProcessed(tx, webhookEventId, {
              paymentId: null,
              error: 'Paiement ou commande introuvable lors de la transaction',
            });
            return { outcome: 'NOT_FOUND' };
          }

          if (
            !payment.providerTransactionId &&
            details.transactionId
          ) {
            await tx.payment.updateMany({
              where: { id: payment.id, providerTransactionId: null },
              data: { providerTransactionId: details.transactionId },
            });
          }

          const now = new Date();

          switch (details.status) {
            case 'pending': {
              await tx.payment.updateMany({
                where: {
                  id: payment.id,
                  status: { in: [PaymentStatus.INITIATED] },
                },
                data: { status: PaymentStatus.PENDING },
              });
              await this.markWebhookProcessed(tx, webhookEventId, {
                apiVerified: true,
                paymentId: payment.id,
              });
              return { outcome: 'PAYMENT_PENDING', orderId: order.id };
            }

            case 'failed':
            case 'cancelled': {
              // NEVER regress a SUCCEEDED payment (guarded compare-and-swap).
              const targetStatus =
                details.status === 'cancelled'
                  ? PaymentStatus.CANCELLED
                  : PaymentStatus.FAILED;
              await tx.payment.updateMany({
                where: {
                  id: payment.id,
                  status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING] },
                },
                data: {
                  status: targetStatus,
                  failureMessage: `Transaction ${details.status} confirmée par l'API fournisseur`,
                },
              });
              await this.markWebhookProcessed(tx, webhookEventId, {
                apiVerified: true,
                paymentId: payment.id,
              });
              return { outcome: `PAYMENT_${targetStatus}`, orderId: order.id };
            }

            case 'refunded': {
              await tx.payment.updateMany({
                where: { id: payment.id, status: PaymentStatus.SUCCEEDED },
                data: { status: PaymentStatus.REFUNDED },
              });
              await this.markWebhookProcessed(tx, webhookEventId, {
                apiVerified: true,
                paymentId: payment.id,
              });
              return { outcome: 'PAYMENT_REFUNDED', orderId: order.id };
            }

            case 'succeeded': {
              const grossAmount = details.amount + details.merchantFees;
              const currencyOk =
                details.currency.toUpperCase() ===
                  payment.currency.toUpperCase() &&
                payment.currency.toUpperCase() === order.currency.toUpperCase();
              const amountOk =
                grossAmount >= payment.amount &&
                payment.amount >= order.totalAmount;
              const referenceOk = details.merchantReference === payment.id;

              if (!currencyOk || !amountOk || !referenceOk) {
                await this.markWebhookFailedNoRetry(
                  tx,
                  webhookEventId,
                  payment.id,
                  `Vérification API échouée: montant/devise/référence incohérent (attendu >= ${payment.amount} ${payment.currency}, reçu net ${details.amount} + frais ${details.merchantFees} = ${grossAmount} ${details.currency}, merchantReference=${details.merchantReference ?? 'null'})`,
                );
                this.logger.warn(
                  `Webhook refusé (incohérence montant/devise/référence) paymentId=${payment.id} orderId=${order.id}`,
                );
                return {
                  outcome: 'VERIFICATION_MISMATCH',
                  orderId: order.id,
                  orderStatus: order.status,
                  credited: false,
                };
              }

              const stockItems = order.items.map((item) => ({
                ticketTypeId: item.ticketTypeId,
                quantity: item.quantity,
              }));

              if (order.status === OrderStatus.PAID) {
                // Already paid (possibly via another attempt or duplicate webhook).
                const existingSucceeded = await tx.payment.findFirst({
                  where: {
                    orderId: order.id,
                    status: PaymentStatus.SUCCEEDED,
                  },
                });
                if (!existingSucceeded) {
                  await tx.payment.update({
                    where: { id: payment.id },
                    data: { status: PaymentStatus.SUCCEEDED, paidAt: now },
                  });
                }
                await this.markWebhookProcessed(tx, webhookEventId, {
                  apiVerified: true,
                  paymentId: payment.id,
                });
                return {
                  outcome: 'ORDER_ALREADY_PAID',
                  orderId: order.id,
                  orderStatus: OrderStatus.PAID,
                  credited: false,
                };
              }

              if (order.status === OrderStatus.PENDING_PAYMENT) {
                if (order.expiresAt.getTime() > now.getTime()) {
                  await this.inventory.confirmReservation(tx, stockItems);
                  await this.promotePaymentToSucceeded(
                    tx,
                    payment.id,
                    order.id,
                    now,
                  );
                  await tx.order.update({
                    where: { id: order.id },
                    data: { status: OrderStatus.PAID, paidAt: now },
                  });
                  await this.expireOpenPayments(
                    tx,
                    order.id,
                    PaymentStatus.EXPIRED,
                    payment.id,
                  );
                  await this.outbox.enqueue(tx, {
                    type: ORDER_PAID_EVENT,
                    aggregateType: 'Order',
                    aggregateId: order.id,
                    payload: { orderId: order.id, reference: order.reference },
                    deduplicationKey: `order.paid:${order.id}`,
                  });
                  await this.markWebhookProcessed(tx, webhookEventId, {
                    apiVerified: true,
                    paymentId: payment.id,
                  });
                  return {
                    outcome: 'ORDER_PAID',
                    orderId: order.id,
                    orderStatus: OrderStatus.PAID,
                    credited: true,
                  };
                }

                // Payment succeeded after expiresAt but sweeper had not run yet:
                // release reservation and fall through to late-payment policy.
                await this.inventory.releaseReservation(tx, stockItems);
                await tx.order.update({
                  where: { id: order.id },
                  data: { status: OrderStatus.EXPIRED },
                });
                await this.expireOpenPayments(
                  tx,
                  order.id,
                  PaymentStatus.EXPIRED,
                  payment.id,
                );
                await this.outbox.enqueue(tx, {
                  type: ORDER_EXPIRED_EVENT,
                  aggregateType: 'Order',
                  aggregateId: order.id,
                  payload: { orderId: order.id, reference: order.reference },
                  deduplicationKey: `order.expired:${order.id}`,
                });
                order.status = OrderStatus.EXPIRED;
              }

              if (
                order.status === OrderStatus.EXPIRED ||
                order.status === OrderStatus.CANCELLED
              ) {
                const reacquired = await this.inventory.trySellAvailableStock(
                  tx,
                  stockItems,
                );
                if (!reacquired) {
                  // Throw to roll back any partial stock increments made in this TX.
                  throw new LatePaymentOutOfStockRollback(
                    order.id,
                    payment.id,
                    webhookEventId,
                    payment.providerTransactionId ?? details.transactionId,
                    payment.amount,
                    payment.currency,
                  );
                }

                await this.promotePaymentToSucceeded(
                  tx,
                  payment.id,
                  order.id,
                  now,
                );
                await tx.order.update({
                  where: { id: order.id },
                  data: {
                    status: OrderStatus.PAID,
                    paidAt: now,
                    cancelledAt: null,
                  },
                });
                await this.expireOpenPayments(
                  tx,
                  order.id,
                  PaymentStatus.EXPIRED,
                  payment.id,
                );
                await this.outbox.enqueue(tx, {
                  type: ORDER_PAID_EVENT,
                  aggregateType: 'Order',
                  aggregateId: order.id,
                  payload: { orderId: order.id, reference: order.reference },
                  deduplicationKey: `order.paid:${order.id}`,
                });
                await this.markWebhookProcessed(tx, webhookEventId, {
                  apiVerified: true,
                  paymentId: payment.id,
                });
                return {
                  outcome: 'LATE_PAYMENT_PAID',
                  orderId: order.id,
                  orderStatus: OrderStatus.PAID,
                  credited: true,
                };
              }

              await this.markWebhookProcessed(tx, webhookEventId, {
                apiVerified: true,
                paymentId: payment.id,
                error: `Commande dans un statut non créditable (${order.status})`,
              });
              return {
                outcome: 'ORDER_NOT_CREDITABLE',
                orderId: order.id,
                orderStatus: order.status,
                credited: false,
              };
            }
          }
        },
        { timeoutMs: 15_000 },
      );
    } catch (error) {
      if (error instanceof LatePaymentOutOfStockRollback) {
        return this.handleLatePaymentOutOfStock(error);
      }
      throw error;
    }
  }

  private async handleLatePaymentOutOfStock(
    rollback: LatePaymentOutOfStockRollback,
  ): Promise<ApplyResult> {
    const refundIdempotencyKey = `late-refund:${rollback.paymentId}`;

    const createdHere = await this.prisma.withTransaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "Order" WHERE "id" = ${rollback.orderId}::uuid FOR UPDATE
      `);

      if (rollback.webhookEventId) {
        const freshEvent = await tx.webhookEvent.findUnique({
          where: { id: rollback.webhookEventId },
        });
        if (freshEvent?.status === WebhookStatus.PROCESSED) return false;
      }

      const order = await tx.order.findUnique({
        where: { id: rollback.orderId },
      });
      // If another concurrent path already recovered the order to PAID, do not refund.
      if (order && order.status === OrderStatus.PAID) {
        await this.promotePaymentToSucceeded(
          tx,
          rollback.paymentId,
          rollback.orderId,
          new Date(),
        );
        await this.markWebhookProcessed(tx, rollback.webhookEventId, {
          apiVerified: true,
          paymentId: rollback.paymentId,
        });
        return false;
      }

      await this.promotePaymentToSucceeded(
        tx,
        rollback.paymentId,
        rollback.orderId,
        new Date(),
      );

      const created = await tx.refund.createMany({
        data: [
          {
            orderId: rollback.orderId,
            paymentId: rollback.paymentId,
            amount: rollback.amount,
            currency: rollback.currency,
            reason: LATE_PAYMENT_REFUND_REASON,
            status: RefundStatus.INITIATED,
            idempotencyKey: refundIdempotencyKey,
          },
        ],
        skipDuplicates: true,
      });

      await this.markWebhookProcessed(tx, rollback.webhookEventId, {
        apiVerified: true,
        paymentId: rollback.paymentId,
        error: `${LATE_PAYMENT_REFUND_REASON}: stock indisponible, remboursement automatique déclenché`,
      });

      return created.count === 1;
    });

    const refund =
      createdHere
        ? await this.prisma.refund.findUnique({
            where: { idempotencyKey: refundIdempotencyKey },
          })
        : null;

    if (refund && refund.status === RefundStatus.INITIATED) {
      try {
        // Refund HTTP call OUTSIDE transaction and outside advisory/row locks.
        const result = await this.gateway.refund({
          paymentId: refund.paymentId,
          providerTransactionId: rollback.providerTransactionId,
          amount: refund.amount,
          currency: refund.currency,
          reason: refund.reason,
          idempotencyKey: refund.idempotencyKey,
        });
        await this.prisma.refund.updateMany({
          where: { id: refund.id, status: RefundStatus.INITIATED },
          data: {
            status:
              result.status === 'succeeded'
                ? RefundStatus.SUCCEEDED
                : RefundStatus.PENDING,
            providerRefundId: result.providerRefundId,
            processedAt:
              result.status === 'succeeded' ? new Date() : null,
          },
        });
      } catch (error) {
        await this.prisma.refund.updateMany({
          where: { id: refund.id },
          data: {
            status: RefundStatus.FAILED,
            failureMessage: (
              error instanceof Error ? error.message : 'Erreur de remboursement'
            ).slice(0, 500),
          },
        });
      }
    }

    return {
      outcome: LATE_PAYMENT_REFUND_REASON,
      orderId: rollback.orderId,
      orderStatus: OrderStatus.EXPIRED,
      credited: false,
    };
  }

  private async promotePaymentToSucceeded(
    tx: TransactionContext,
    paymentId: string,
    orderId: string,
    now: Date,
  ): Promise<void> {
    const existing = await tx.payment.findFirst({
      where: { orderId, status: PaymentStatus.SUCCEEDED },
      select: { id: true },
    });
    if (existing && existing.id !== paymentId) {
      // Partial unique index Payment_one_succeeded_per_order_key protection.
      return;
    }
    await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING, PaymentStatus.FAILED, PaymentStatus.EXPIRED, PaymentStatus.CANCELLED] },
      },
      data: {
        status: PaymentStatus.SUCCEEDED,
        paidAt: now,
        failureCode: null,
        failureMessage: null,
      },
    });
  }

  private async resolveOrderIdForPayment(
    paymentId: string,
  ): Promise<string | null> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: { orderId: true },
    });
    return payment?.orderId ?? null;
  }

  private externalEventIdFor(payload: BictorysWebhookPayload): string {
    return `bictorys:${payload.type ?? 'transaction'}:${payload.id}:${payload.status.toLowerCase()}`;
  }

  private async markWebhookProcessed(
    tx: TransactionContext,
    webhookEventId: string | null,
    params: {
      apiVerified?: boolean;
      paymentId: string | null;
      error?: string | null;
    },
  ): Promise<void> {
    if (!webhookEventId) return;
    await tx.webhookEvent.updateMany({
      where: { id: webhookEventId },
      data: {
        status: WebhookStatus.PROCESSED,
        processedAt: new Date(),
        apiVerified: params.apiVerified ?? false,
        paymentId: params.paymentId,
        processingError: params.error ?? null,
        lockedAt: null,
      },
    });
  }

  private async markWebhookFailedNoRetry(
    tx: TransactionContext,
    webhookEventId: string | null,
    paymentId: string,
    reason: string,
  ): Promise<void> {
    if (!webhookEventId) return;
    await tx.webhookEvent.updateMany({
      where: { id: webhookEventId },
      data: {
        status: WebhookStatus.FAILED,
        apiVerified: true,
        paymentId,
        processedAt: new Date(),
        processingError: reason.slice(0, 1_000),
        attempts: { increment: 1 },
        nextRetryAt: null,
        lockedAt: null,
      },
    });
  }

  private async scheduleWebhookRetry(
    webhookEventId: string,
    currentAttempts: number,
    error: unknown,
  ): Promise<WebhookHandleResult> {
    const attempts = currentAttempts + 1;
    const isRetryable =
      error instanceof PaymentProviderException
        ? error.isRetryable
        : true; // DB lock/deadlock/transient failures are retryable

    const maxAttempts = 20;
    const shouldRetry = isRetryable && attempts < maxAttempts;
    const backoffMs = Math.min(300_000, 5_000 * 2 ** Math.min(attempts - 1, 6));

    await this.prisma.webhookEvent.updateMany({
      where: { id: webhookEventId, status: { not: WebhookStatus.PROCESSED } },
      data: {
        status: WebhookStatus.FAILED,
        attempts,
        nextRetryAt: shouldRetry
          ? new Date(Date.now() + backoffMs)
          : null,
        processingError: (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 1_000),
        lockedAt: null,
      },
    });

    this.logger.warn(
      `Traitement webhook ${webhookEventId} en échec (tentative ${attempts}, retry=${shouldRetry}): ${error instanceof Error ? error.message : 'erreur inconnue'}`,
    );

    return {
      received: true,
      retryScheduled: shouldRetry,
      outcome: 'RETRY_SCHEDULED',
    };
  }
}
