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
  EventStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RefundStatus,
  TicketStatus,
  WebhookStatus,
} from '../../generated/prisma/client.js';
import type { Payment, Refund } from '../../generated/prisma/client.js';
import { getPaymentOptions } from '../../config/payment.config';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionContext } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/queue/outbox.service';
import { OutboxWorker } from '../../infrastructure/queue/outbox.worker';
import { PAYMENT_GATEWAY } from '../../infrastructure/payment/payment-gateway.port';
import type {
  PaymentGateway,
  ProviderTransactionDetails,
} from '../../infrastructure/payment/payment-gateway.port';
import { PaymentProviderException } from '../../infrastructure/payment/payment-gateway.port';
import { TICKET_INVENTORY_PORT } from '../orders/application/ports/ticket-inventory.port';
import type { TicketInventoryPort } from '../orders/application/ports/ticket-inventory.port';
import { PROMO_CODE_INVENTORY_PORT } from '../orders/application/ports/promo-code-inventory.port';
import type { PromoCodeInventoryPort } from '../orders/application/ports/promo-code-inventory.port';
import { OrderNotFoundException } from '../orders/domain/exceptions/order-not-found.exception';
import {
  OrderExpiredException,
  OrderNotPayableException,
} from '../orders/domain/exceptions/order-expired.exception';
import {
  ORDER_EXPIRED_EVENT,
  ORDER_PAID_EVENT,
  REFUND_SUCCEEDED_EVENT,
} from '../../shared/events/outbox-event-types';
import {
  safeEqualSecret,
  sha256,
} from '../../shared/utils/crypto.util';
import { extractSqlOrPrismaCode } from '../../shared/utils/sql-error.util';
import { allocateRefundShares } from './refund-allocation';
import {
  OrderTotalNotZeroException,
  PaymentNotRefundableException,
  RefundAmountExhaustedException,
  RefundNotFoundException,
  TicketNotRefundableException,
} from './payment-exceptions';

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

export interface CompleteZeroAmountOrderInput {
  orderId: string;
  method?: PaymentMethod | null;
}

export interface RequestRefundInput {
  orderId: string;
  ticketIds: string[];
  reason: string;
  idempotencyKey: string;
  createdByUserId?: string | null;
  allowCheckedIn?: boolean;
  restock?: boolean;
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
  /**
   * In-process coalescing of PSP refund calls by Refund.id. Concurrent replays of the
   * same idempotency key await the creator's PSP call instead of calling the PSP again
   * or returning a half-applied INITIATED state. Bictorys has no native idempotency key,
   * so we never invoke gateway.refund twice for the same Refund concurrently.
   */
  private readonly inFlightRefundGatewayCalls = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(TICKET_INVENTORY_PORT) private readonly inventory: TicketInventoryPort,
    @Inject(PROMO_CODE_INVENTORY_PORT)
    private readonly promoInventory: PromoCodeInventoryPort,
    private readonly outbox: OutboxService,
    private readonly outboxWorker: OutboxWorker,
  ) {}

  /**
   * Initiates a Mobile Money charge for a PENDING_PAYMENT order.
   * - TX 1 (short): lock Order, supersede previous open payments, create Payment INITIATED row.
   * - Network call to gateway OUTSIDE any transaction / lock.
   * - Persist providerTransactionId and checkoutUrl afterwards.
   */
  async initiatePayment(input: InitiatePaymentInput): Promise<Payment> {
    const prepared = await this.prisma.withTransaction(
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "Order" WHERE "id" = ${input.orderId}::uuid FOR UPDATE
        `);
        const order = await tx.order.findUnique({
          where: { id: input.orderId },
          include: { items: true },
        });
        if (!order) {
          throw new OrderNotFoundException();
        }
        if (order.totalAmount === 0) {
          const zeroPayment = await this.completeZeroAmountOrderInTx(tx, {
            orderId: order.id,
            method: input.method,
          });
          return { isZero: true as const, order, payment: zeroPayment };
        }
        if (order.totalAmount < 0) {
          throw new OrderTotalNotZeroException();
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

        return { isZero: false as const, order, payment };
      },
      { timeoutMs: 15_000, maxWaitMs: 15_000 },
    );

    if (prepared.isZero) {
      if (this.gateway.driver === 'fake') {
        await this.outboxWorker.drain(50);
      }
      return prepared.payment;
    }

    if (prepared.payment.amount <= 0) {
      throw new OrderTotalNotZeroException();
    }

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

  /**
   * Completes a 0 XOF order without any PSP call: confirms the reservation,
   * creates a SUCCEEDED 0-amount Payment (idempotencyKey zero:<orderId>),
   * marks Order PAID and enqueues order.paid (which issues tickets via Outbox).
   * Promo quota is consumed (NOT released).
   */
  async completeZeroAmountOrder(
    input: CompleteZeroAmountOrderInput,
  ): Promise<Payment> {
    const payment = await this.prisma.withTransaction(
      (tx) => this.completeZeroAmountOrderInTx(tx, input),
      { timeoutMs: 15_000, maxWaitMs: 15_000 },
    );
    if (this.gateway.driver === 'fake') {
      await this.outboxWorker.drain(50);
    }
    return payment;
  }

  private async completeZeroAmountOrderInTx(
    tx: TransactionContext,
    input: CompleteZeroAmountOrderInput,
  ): Promise<Payment> {
    await tx.$queryRaw(Prisma.sql`
      SELECT "id" FROM "Order" WHERE "id" = ${input.orderId}::uuid FOR UPDATE
    `);
    const order = await tx.order.findUnique({
      where: { id: input.orderId },
      include: { items: true },
    });
    if (!order) throw new OrderNotFoundException();
    if (order.totalAmount !== 0) throw new OrderTotalNotZeroException();

    const zeroKey = `zero:${order.id}`;
    if (order.status === OrderStatus.PAID) {
      const existingZero =
        (await tx.payment.findUnique({ where: { idempotencyKey: zeroKey } })) ??
        (await tx.payment.findFirst({
          where: { orderId: order.id, status: PaymentStatus.SUCCEEDED },
        }));
      if (existingZero) return existingZero;
      throw new ConflictException({
        code: 'ORDER_ALREADY_PAID',
        message: 'Cette commande est déjà payée.',
      });
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new OrderNotPayableException(
        `Cette commande n'est plus payable (statut: ${order.status}).`,
      );
    }

    const now = new Date();
    if (order.expiresAt.getTime() <= now.getTime()) {
      throw new OrderExpiredException();
    }

    await this.inventory.confirmReservation(
      tx,
      order.items.map((item) => ({
        ticketTypeId: item.ticketTypeId,
        quantity: item.quantity,
      })),
    );
    await this.expireOpenPayments(tx, order.id, PaymentStatus.EXPIRED);

    const method = input.method ?? null;
    const payment = await tx.payment.upsert({
      where: { idempotencyKey: zeroKey },
      update: {
        status: PaymentStatus.SUCCEEDED,
        amount: 0,
        currency: order.currency,
        method,
        providerTransactionId: null,
        providerReference: null,
        checkoutUrl: null,
        paidAt: now,
        failureCode: null,
        failureMessage: null,
      },
      create: {
        orderId: order.id,
        provider: 'BICTORYS',
        method,
        status: PaymentStatus.SUCCEEDED,
        amount: 0,
        currency: order.currency,
        idempotencyKey: zeroKey,
        providerTransactionId: null,
        paidAt: now,
      },
    });

    await tx.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.PAID, paidAt: now },
    });

    await this.outbox.enqueue(tx, {
      type: ORDER_PAID_EVENT,
      aggregateType: 'Order',
      aggregateId: order.id,
      payload: { orderId: order.id, reference: order.reference },
      deduplicationKey: `order.paid:${order.id}`,
    });

    return payment;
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
      payment.status === PaymentStatus.PARTIALLY_REFUNDED ||
      payment.status === PaymentStatus.REFUNDED
    ) {
      // Already credited; never regress SUCCEEDED / PARTIALLY_REFUNDED / REFUNDED here.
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
              const rawRefunded = Number(details.raw?.refundedAmount ?? 0);
              const pspRefundedTotal =
                Number.isFinite(rawRefunded) && rawRefunded > 0
                  ? Math.min(payment.amount, Math.floor(rawRefunded))
                  : payment.amount;
              const refundResult = await this.syncRefundsWithProviderInTx(tx, {
                order,
                payment,
                webhookEventId,
                pspRefundedTotal,
                detailsTxId: details.transactionId,
                source: 'PSP_WEBHOOK_MANUAL',
              });
              return {
                outcome: refundResult.outcome === 'REFUND_IGNORED' ? 'REFUND_IGNORED' : 'PAYMENT_REFUNDED',
                orderId: order.id,
                orderStatus: refundResult.orderStatus,
                credited: false,
              };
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

              const rawRefundedAmount = Number(details.raw?.refundedAmount ?? 0);
              if (
                (order.status === OrderStatus.PAID ||
                  order.status === OrderStatus.PARTIALLY_REFUNDED) &&
                Number.isFinite(rawRefundedAmount) &&
                rawRefundedAmount > 0
              ) {
                await this.syncRefundsWithProviderInTx(tx, {
                  order,
                  payment,
                  webhookEventId,
                  pspRefundedTotal: Math.floor(rawRefundedAmount),
                  detailsTxId: details.transactionId,
                  source: 'PSP_WEBHOOK_MANUAL',
                });
              }

              if (order.status === OrderStatus.PAID) {
                // Already paid (possibly via another attempt or duplicate webhook).
                const freshOrder = await tx.order.findUniqueOrThrow({
                  where: { id: order.id },
                });
                if (freshOrder.status === OrderStatus.PAID) {
                  await this.promotePaymentToSucceeded(
                    tx,
                    payment.id,
                    order.id,
                    now,
                  );
                }
                await this.markWebhookProcessed(tx, webhookEventId, {
                  apiVerified: true,
                  paymentId: payment.id,
                });
                return {
                  outcome: 'ORDER_ALREADY_PAID',
                  orderId: order.id,
                  orderStatus: freshOrder.status,
                  credited: false,
                };
              }

              if (order.status === OrderStatus.PARTIALLY_REFUNDED) {
                await this.markWebhookProcessed(tx, webhookEventId, {
                  apiVerified: true,
                  paymentId: payment.id,
                  error: `Commande partiellement remboursée (statut préservé: ${order.status})`,
                });
                return {
                  outcome: 'ORDER_NOT_CREDITABLE',
                  orderId: order.id,
                  orderStatus: OrderStatus.PARTIALLY_REFUNDED,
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
                // guarded PENDING_PAYMENT -> EXPIRED transition releases reservation + promo once.
                const expiredTransition = await tx.order.updateMany({
                  where: {
                    id: order.id,
                    status: OrderStatus.PENDING_PAYMENT,
                  },
                  data: { status: OrderStatus.EXPIRED },
                });
                if (expiredTransition.count === 1) {
                  await this.inventory.releaseReservation(tx, stockItems);
                  if (order.promoCodeId) {
                    await this.promoInventory.releaseRedemption(
                      tx,
                      order.promoCodeId,
                    );
                  }
                }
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
        if (result.status === 'succeeded') {
          await this.prisma.withTransaction(
            (tx) =>
              this.applyRefundSucceededInTx(
                tx,
                refund.id,
                result.providerRefundId,
                { restock: false, source: LATE_PAYMENT_REFUND_REASON },
              ),
            { timeoutMs: 15_000, maxWaitMs: 15_000 },
          );
          if (this.gateway.driver === 'fake') {
            await this.outboxWorker.drain(50);
          }
        } else {
          await this.prisma.refund.updateMany({
            where: { id: refund.id, status: RefundStatus.INITIATED },
            data: {
              status: RefundStatus.PENDING,
              providerRefundId: result.providerRefundId,
            },
          });
        }
      } catch (error) {
        const message = (
          error instanceof Error ? error.message : 'Erreur de remboursement'
        ).slice(0, 500);
        if (
          error instanceof PaymentProviderException &&
          !error.isRetryable
        ) {
          await this.markRefundFailed(refund.id, message);
        }
        this.logger.warn(
          `Remboursement automatique paiement tardif ${refund.id} en attente: ${message}`,
        );
      }
    }

    return {
      outcome: LATE_PAYMENT_REFUND_REASON,
      orderId: rollback.orderId,
      orderStatus: OrderStatus.EXPIRED,
      credited: false,
    };
  }

  /**
   * Business refund of selected tickets of a paid order.
   * NO HTTP route exposes this in Phase 0 (Phase 2 will wire an organizer-protected route).
   *
   * Guarantees:
   * - Order row FOR UPDATE serializes budget, ticket eligibility and idempotency checks.
   * - Deterministic shares (subtotal - discount allocated per ticket, independent of batch order).
   * - Idempotency-Key is hashed (never stored in clear beyond internal key) and deduplicated.
   * - gateway.refund runs OUTSIDE DB transactions.
   * - Non-retryable provider rejection marks Refund FAILED and releases RefundTicket (ticket can be refunded again).
   *   Retryable errors keep Refund INITIATED for background reconciliation.
   */
  async requestRefund(input: RequestRefundInput): Promise<Refund> {
    const reason = (input.reason ?? '').trim();
    if (reason.length < 1 || reason.length > 500) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Le motif du remboursement est requis (1 à 500 caractères).',
      });
    }
    const rawKey = (input.idempotencyKey ?? '').trim();
    if (!rawKey || rawKey.length > 200) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Une clé d’idempotence valide est requise.',
      });
    }
    const ticketIds = [...new Set(input.ticketIds ?? [])].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (ticketIds.length === 0) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Au moins un billet doit être sélectionné pour le remboursement.',
      });
    }

    const internalKey = `rfd:${input.orderId.slice(0, 8)}:${sha256(rawKey).slice(0, 32)}`;

    const fastExisting = await this.prisma.refund.findUnique({
      where: { idempotencyKey: internalKey },
    });
    if (fastExisting) {
      return this.awaitConcurrentRefund(fastExisting.id, true);
    }

    interface PreparedRefund {
      refundId: string;
      callGateway: boolean;
      paymentId?: string;
      providerTransactionId?: string;
      amount?: number;
      currency?: string;
      reason?: string;
      idempotencyKey: string;
    }

    let prepared: PreparedRefund;
    try {
      prepared = await this.prisma.withTransaction(
        async (tx): Promise<PreparedRefund> => {
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "Order" WHERE "id" = ${input.orderId}::uuid FOR UPDATE
          `);
          const order = await tx.order.findUnique({
            where: { id: input.orderId },
            include: {
              items: { include: { tickets: true } },
            },
          });
          if (!order) throw new OrderNotFoundException();

          // Re-check under Order lock (serializes concurrent same-key requests).
          const existingInTx = await tx.refund.findUnique({
            where: { idempotencyKey: internalKey },
          });
          if (existingInTx) {
            return {
              refundId: existingInTx.id,
              callGateway: false,
              idempotencyKey: internalKey,
            };
          }

          const payment = await tx.payment.findFirst({
            where: {
              orderId: order.id,
              status: {
                in: [PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED],
              },
            },
            orderBy: { paidAt: 'desc' },
          });
          if (!payment || payment.amount <= 0 || !payment.providerTransactionId) {
            throw new PaymentNotRefundableException();
          }

          const budgetAgg = await tx.refund.aggregate({
            where: {
              paymentId: payment.id,
              status: {
                in: [
                  RefundStatus.INITIATED,
                  RefundStatus.PENDING,
                  RefundStatus.SUCCEEDED,
                ],
              },
            },
            _sum: { amount: true },
          });
          const budgetRemaining =
            payment.amount - (budgetAgg._sum.amount ?? 0);
          if (budgetRemaining <= 0) {
            throw new RefundAmountExhaustedException();
          }

          // Lock target Ticket rows in deterministic id order, then read relations.
          for (const tid of ticketIds) {
            await tx.$queryRaw(Prisma.sql`
              SELECT "id" FROM "Ticket" WHERE "id" = ${tid}::uuid FOR UPDATE
            `);
          }
          const lockedTickets = await tx.ticket.findMany({
            where: { id: { in: ticketIds } },
            include: {
              orderItem: true,
              refundTickets: { where: { releasedAt: null } },
            },
          });
          const byId = new Map(lockedTickets.map((t) => [t.id, t]));
          const allowCheckedIn = input.allowCheckedIn === true;

          for (const tid of ticketIds) {
            const ticket = byId.get(tid);
            if (!ticket || ticket.orderItem.orderId !== order.id) {
              throw new NotFoundException({
                code: 'TICKET_NOT_FOUND',
                message: 'Billet introuvable sur cette commande.',
              });
            }
            const eligibleStatus =
              ticket.status === TicketStatus.ACTIVE ||
              (allowCheckedIn && ticket.status === TicketStatus.CHECKED_IN);
            if (!eligibleStatus) {
              throw new TicketNotRefundableException(
                'Ce billet ne peut pas être remboursé dans son état actuel.',
                { ticketId: tid, status: ticket.status },
              );
            }
            if (ticket.refundTickets.length > 0) {
              throw new TicketNotRefundableException(
                'Ce billet fait déjà l’objet d’un remboursement en cours ou abouti.',
                { ticketId: tid },
              );
            }
          }

          const allOrderTickets = order.items.flatMap((item) =>
            item.tickets.map((t) => ({
              id: t.id,
              unitPrice: item.unitPrice,
            })),
          );
          const allocations = allocateRefundShares({
            allOrderTickets,
            subtotalAmount: order.subtotalAmount,
            discountAmount: order.discountAmount,
            selectedTicketIds: ticketIds,
            budgetRemaining,
          });
          const amount = allocations.reduce((sum, a) => sum + a.amount, 0);
          if (amount <= 0) {
            throw new RefundAmountExhaustedException();
          }

          const refund = await tx.refund.create({
            data: {
              orderId: order.id,
              paymentId: payment.id,
              amount,
              currency: payment.currency,
              reason,
              status: RefundStatus.INITIATED,
              idempotencyKey: internalKey,
              createdByUserId: input.createdByUserId ?? null,
              refundTickets: {
                create: allocations.map((a) => ({
                  ticketId: a.ticketId,
                  amount: a.amount,
                })),
              },
            },
          });

          return {
            refundId: refund.id,
            callGateway: true,
            paymentId: payment.id,
            providerTransactionId: payment.providerTransactionId,
            amount: refund.amount,
            currency: refund.currency,
            reason: refund.reason,
            idempotencyKey: internalKey,
          };
        },
        { timeoutMs: 15_000, maxWaitMs: 15_000 },
      );
    } catch (error) {
      const errCode = extractSqlOrPrismaCode(error);
      if (errCode === 'P2002' || errCode === '23505') {
        const existing = await this.prisma.refund.findUnique({
          where: { idempotencyKey: internalKey },
        });
        if (existing) {
          return this.awaitConcurrentRefund(existing.id, true);
        }
      }
      throw error;
    }

    if (prepared.callGateway) {
      await this.runCoalescedRefundGatewayCall(prepared, input.restock);
      const finalRefund = await this.prisma.refund.findUnique({
        where: { id: prepared.refundId },
      });
      if (!finalRefund) throw new RefundNotFoundException();
      return finalRefund;
    }

    return this.awaitConcurrentRefund(prepared.refundId, true);
  }

  /**
   * Performs a single PSP refund attempt (outside any DB transaction) and applies the
   * resulting state. Never throws for PSP errors: retryable errors keep the Refund
   * INITIATED for background reconciliation; non-retryable ones mark it FAILED.
   */
  private async executeGatewayRefund(
    prepared: {
      refundId: string;
      paymentId?: string;
      providerTransactionId?: string;
      amount?: number;
      currency?: string;
      reason?: string;
      idempotencyKey: string;
    },
    restock: boolean | undefined,
  ): Promise<void> {
    try {
      const result = await this.gateway.refund({
        paymentId: prepared.paymentId!,
        providerTransactionId: prepared.providerTransactionId!,
        amount: prepared.amount!,
        currency: prepared.currency!,
        reason: prepared.reason!,
        idempotencyKey: prepared.idempotencyKey,
      });

      if (result.status === 'succeeded') {
        await this.prisma.withTransaction(
          (tx) =>
            this.applyRefundSucceededInTx(
              tx,
              prepared.refundId,
              result.providerRefundId,
              { restock },
            ),
          { timeoutMs: 15_000, maxWaitMs: 15_000 },
        );
        if (this.gateway.driver === 'fake') {
          await this.outboxWorker.drain(50);
        }
      } else {
        await this.prisma.refund.updateMany({
          where: { id: prepared.refundId, status: RefundStatus.INITIATED },
          data: {
            status: RefundStatus.PENDING,
            providerRefundId: result.providerRefundId,
          },
        });
      }
    } catch (error) {
      const message = (
        error instanceof Error ? error.message : 'Erreur de remboursement'
      ).slice(0, 500);
      const nonRetryable =
        error instanceof PaymentProviderException && !error.isRetryable;
      if (nonRetryable) {
        await this.markRefundFailed(prepared.refundId, message);
      }
      this.logger.warn(
        `Remboursement ${prepared.refundId} non finalisé (nonRetryable=${nonRetryable}): ${message}`,
      );
    }
  }

  /**
   * Coalesces concurrent in-process PSP calls for one Refund. Registration in the map
   * happens synchronously (before any await) via Promise.resolve().then(...), and the
   * entry is only removed once DB transitions and fake Outbox draining have completed.
   */
  private async runCoalescedRefundGatewayCall(
    prepared: {
      refundId: string;
      paymentId?: string;
      providerTransactionId?: string;
      amount?: number;
      currency?: string;
      reason?: string;
      idempotencyKey: string;
    },
    restock: boolean | undefined,
  ): Promise<void> {
    const existingTask = this.inFlightRefundGatewayCalls.get(prepared.refundId);
    if (existingTask) {
      await existingTask;
      return;
    }

    const task = Promise.resolve().then(() =>
      this.executeGatewayRefund(prepared, restock),
    );
    this.inFlightRefundGatewayCalls.set(prepared.refundId, task);
    try {
      await task;
    } finally {
      if (this.inFlightRefundGatewayCalls.get(prepared.refundId) === task) {
        this.inFlightRefundGatewayCalls.delete(prepared.refundId);
      }
    }
  }

  /**
   * Reads the outcome of a Refund created by another (or previous) call. Waits for the
   * in-process creator's PSP call if still running; for cross-process creators that
   * leave the Refund INITIATED, polls briefly (up to ~5s in 100ms steps).
   */
  private async awaitConcurrentRefund(
    refundId: string,
    pollIfInitiated: boolean,
  ): Promise<Refund> {
    const inFlight = this.inFlightRefundGatewayCalls.get(refundId);
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // Ignore rejection here; the persisted state is read below.
      }
    }

    let refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
    });
    if (!refund) throw new RefundNotFoundException();

    if (pollIfInitiated && refund.status === RefundStatus.INITIATED) {
      const deadline = Date.now() + 5_000;
      while (refund.status === RefundStatus.INITIATED && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          setTimeout(() => resolve(), 100);
        });
        const fresh = await this.prisma.refund.findUnique({
          where: { id: refundId },
        });
        if (!fresh) throw new RefundNotFoundException();
        refund = fresh;
      }
    }

    return refund;
  }

  /**
   * Reconciles a PENDING or INITIATED Refund against the payment provider (outside DB TX).
   * Returns true when a terminal state (SUCCEEDED or FAILED) was confirmed and applied.
   */
  async reconcileRefund(refundId: string): Promise<boolean> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: { payment: true },
    });
    if (!refund) return false;
    if (
      refund.status !== RefundStatus.PENDING &&
      refund.status !== RefundStatus.INITIATED
    ) {
      return false;
    }
    const providerTransactionId = refund.payment.providerTransactionId;
    if (!providerTransactionId) return false;

    const refundInput = {
      paymentId: refund.paymentId,
      providerTransactionId,
      amount: refund.amount,
      currency: refund.currency,
      reason: refund.reason,
      idempotencyKey: refund.idempotencyKey,
    };

    let providerStatus: 'pending' | 'succeeded' | 'failed' = 'pending';
    let providerRefundId: string | null | undefined = refund.providerRefundId;
    try {
      if (this.gateway.getRefund) {
        const res = await this.gateway.getRefund(refundInput);
        providerStatus = res.status;
        providerRefundId = res.providerRefundId ?? providerRefundId;
      } else {
        const details = await this.gateway.getTransaction(providerTransactionId);
        providerStatus = details.status === 'refunded' ? 'succeeded' : 'pending';
      }
    } catch {
      return false;
    }

    if (providerStatus === 'succeeded') {
      await this.prisma.withTransaction(
        (tx) =>
          this.applyRefundSucceededInTx(
            tx,
            refund.id,
            providerRefundId ?? undefined,
            { source: 'REFUND_RECONCILIATION' },
          ),
        { timeoutMs: 15_000, maxWaitMs: 15_000 },
      );
      if (this.gateway.driver === 'fake') {
        await this.outboxWorker.drain(50);
      }
      return true;
    }

    if (providerStatus === 'failed') {
      return this.markRefundFailed(
        refund.id,
        'Remboursement échoué confirmé par le fournisseur',
      );
    }

    if (refund.status === RefundStatus.INITIATED) {
      await this.prisma.refund.updateMany({
        where: { id: refund.id, status: RefundStatus.INITIATED },
        data: { status: RefundStatus.PENDING },
      });
    }
    return false;
  }

  /**
   * Idempotently marks a Refund SUCCEEDED and applies all side effects atomically.
   * MUST be called inside a transaction; also safe to call under an already-held Order FOR UPDATE lock.
   * Emits Outbox `refund.succeeded` and exactly ONE AuditLog per Refund transition.
   */
  async applyRefundSucceededInTx(
    tx: TransactionContext,
    refundId: string,
    providerRefundId?: string | null,
    options?: { restock?: boolean; source?: string },
  ): Promise<void> {
    const initial = await tx.refund.findUnique({
      where: { id: refundId },
      select: { orderId: true },
    });
    if (!initial) throw new RefundNotFoundException();

    await tx.$queryRaw(Prisma.sql`
      SELECT "id" FROM "Order" WHERE "id" = ${initial.orderId}::uuid FOR UPDATE
    `);

    const refund = await tx.refund.findUnique({
      where: { id: refundId },
      include: { refundTickets: true, payment: true },
    });
    if (!refund) throw new RefundNotFoundException();
    if (refund.status === RefundStatus.SUCCEEDED) return;

    const now = new Date();
    const transitioned = await tx.refund.updateMany({
      where: {
        id: refund.id,
        status: { in: [RefundStatus.INITIATED, RefundStatus.PENDING] },
      },
      data: {
        status: RefundStatus.SUCCEEDED,
        processedAt: now,
        failureMessage: null,
        ...(providerRefundId ? { providerRefundId } : {}),
      },
    });
    if (transitioned.count !== 1) return;

    const order = await tx.order.findUnique({
      where: { id: refund.orderId },
      include: {
        event: { select: { organizerId: true, status: true, endsAt: true } },
      },
    });
    if (!order) throw new OrderNotFoundException();

    if (refund.refundTickets.length > 0) {
      const activeLinks = refund.refundTickets.filter((l) => l.releasedAt === null);
      const linkTicketIds = [...new Set(activeLinks.map((l) => l.ticketId))].sort(
        (a, b) => (a < b ? -1 : a > b ? 1 : 0),
      );
      for (const tid of linkTicketIds) {
        await tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "Ticket" WHERE "id" = ${tid}::uuid FOR UPDATE
        `);
      }

      if (linkTicketIds.length > 0) {
        const eligibleTickets = await tx.ticket.findMany({
          where: {
            id: { in: linkTicketIds },
            status: { in: [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN] },
          },
          include: { orderItem: { select: { ticketTypeId: true } } },
        });

        if (eligibleTickets.length > 0) {
          const eligibleIds = eligibleTickets.map((t) => t.id);
          await tx.ticket.updateMany({
            where: {
              id: { in: eligibleIds },
              status: { in: [TicketStatus.ACTIVE, TicketStatus.CHECKED_IN] },
            },
            data: { status: TicketStatus.REFUNDED },
          });

          const shouldRestock =
            options?.restock ??
            (order.event.status !== EventStatus.CANCELLED &&
              order.event.endsAt.getTime() > now.getTime());
          if (shouldRestock) {
            const byType = new Map<string, number>();
            for (const t of eligibleTickets) {
              byType.set(
                t.orderItem.ticketTypeId,
                (byType.get(t.orderItem.ticketTypeId) ?? 0) + 1,
              );
            }
            await this.inventory.restockRefunded(
              tx,
              [...byType.entries()].map(([ticketTypeId, quantity]) => ({
                ticketTypeId,
                quantity,
              })),
            );
          }
        }
      }

      // Payment status from total succeeded refunds for this payment.
      const paymentRefundedAgg = await tx.refund.aggregate({
        where: { paymentId: refund.paymentId, status: RefundStatus.SUCCEEDED },
        _sum: { amount: true },
      });
      const totalRefundedForPayment = paymentRefundedAgg._sum.amount ?? 0;
      const nextPaymentStatus =
        totalRefundedForPayment >= refund.payment.amount
          ? PaymentStatus.REFUNDED
          : PaymentStatus.PARTIALLY_REFUNDED;
      await tx.payment.updateMany({
        where: {
          id: refund.paymentId,
          status: { in: [PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED] },
        },
        data: { status: nextPaymentStatus },
      });

      // Order status: REFUNDED if all tickets refunded OR full amount covered, else PARTIALLY_REFUNDED.
      const orderTickets = await tx.ticket.findMany({
        where: { orderItem: { orderId: order.id } },
        select: { status: true },
      });
      const allTicketsRefunded =
        orderTickets.length > 0 &&
        orderTickets.every((t) => t.status === TicketStatus.REFUNDED);
      const orderRefundAgg = await tx.refund.aggregate({
        where: { orderId: order.id, status: RefundStatus.SUCCEEDED },
        _sum: { amount: true },
      });
      const totalRefundedForOrder = orderRefundAgg._sum.amount ?? 0;
      const nextOrderStatus =
        allTicketsRefunded ||
        (order.totalAmount > 0 && totalRefundedForOrder >= order.totalAmount)
          ? OrderStatus.REFUNDED
          : OrderStatus.PARTIALLY_REFUNDED;

      await tx.order.updateMany({
        where: {
          id: order.id,
          status: { in: [OrderStatus.PAID, OrderStatus.PARTIALLY_REFUNDED] },
        },
        data: { status: nextOrderStatus },
      });
    }

    await this.outbox.enqueue(tx, {
      type: REFUND_SUCCEEDED_EVENT,
      aggregateType: 'Refund',
      aggregateId: refund.id,
      payload: { refundId: refund.id, orderId: refund.orderId },
      deduplicationKey: `refund.succeeded:${refund.id}`,
    });

    await tx.auditLog.create({
      data: {
        actorUserId: refund.createdByUserId ?? null,
        organizerId: order.event.organizerId,
        action: 'REFUND_SUCCEEDED',
        entityType: 'Refund',
        entityId: refund.id,
        after: {
          refundId: refund.id,
          orderId: refund.orderId,
          paymentId: refund.paymentId,
          amount: refund.amount,
          currency: refund.currency,
          status: 'SUCCEEDED',
          source: options?.source ?? 'LOCAL_REFUND',
        },
      },
    });
  }

  /**
   * Synchronizes local Refunds after a verified PSP-side refund signal (`refunded` webhook or
   * partial `refundedAmount` reported by getTransaction).
   * - Completes local INITIATED/PENDING Refunds first.
   * - Creates a reconciliation Refund ONLY for any remaining PSP-refunded budget not yet reflected locally.
   * Idempotent under Order FOR UPDATE + WebhookEvent PROCESSED guard + unique idempotency keys.
   */
  private async syncRefundsWithProviderInTx(
    tx: TransactionContext,
    params: {
      order: {
        id: string;
        status: OrderStatus;
        subtotalAmount: number;
        discountAmount: number;
        totalAmount: number;
      };
      payment: { id: string; amount: number; status: PaymentStatus };
      webhookEventId: string | null;
      pspRefundedTotal: number;
      detailsTxId: string;
      source: string;
    },
  ): Promise<{ outcome: string; orderStatus: OrderStatus }> {
    const { order, payment, webhookEventId } = params;

    if (
      payment.status !== PaymentStatus.SUCCEEDED &&
      payment.status !== PaymentStatus.PARTIALLY_REFUNDED &&
      payment.status !== PaymentStatus.REFUNDED
    ) {
      await this.markWebhookProcessed(tx, webhookEventId, {
        apiVerified: true,
        paymentId: payment.id,
        error: `Webhook remboursement ignoré (statut paiement ${payment.status})`,
      });
      return { outcome: 'REFUND_IGNORED', orderStatus: order.status };
    }

    const openRefunds = await tx.refund.findMany({
      where: {
        paymentId: payment.id,
        status: { in: [RefundStatus.INITIATED, RefundStatus.PENDING] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    for (const openRefund of openRefunds) {
      await this.applyRefundSucceededInTx(
        tx,
        openRefund.id,
        openRefund.providerRefundId ?? undefined,
        { source: 'PSP_WEBHOOK' },
      );
    }

    const freshOrder = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    const freshPayment = await tx.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
    const sumAgg = await tx.refund.aggregate({
      where: { paymentId: payment.id, status: RefundStatus.SUCCEEDED },
      _sum: { amount: true },
    });
    const totalSucceeded = sumAgg._sum.amount ?? 0;
    const remainingBudget = freshPayment.amount - totalSucceeded;
    const unreflectedAmount = Math.max(
      0,
      Math.min(remainingBudget, Math.floor(params.pspRefundedTotal) - totalSucceeded),
    );

    if (unreflectedAmount > 0) {
      const allTickets = await tx.ticket.findMany({
        where: { orderItem: { orderId: order.id } },
        include: {
          orderItem: { select: { unitPrice: true } },
          refundTickets: { where: { releasedAt: null } },
        },
        orderBy: { id: 'asc' },
      });
      const candidateIds = allTickets
        .filter(
          (t) =>
            (t.status === TicketStatus.ACTIVE ||
              t.status === TicketStatus.CHECKED_IN) &&
            t.refundTickets.length === 0,
        )
        .map((t) => t.id);

      const allOrderTicketUnits = allTickets.map((t) => ({
        id: t.id,
        unitPrice: t.orderItem.unitPrice,
      }));
      // Fixed share of each ticket across the whole order (uncapped).
      const fixedShares = new Map(
        allocateRefundShares({
          allOrderTickets: allOrderTicketUnits,
          subtotalAmount: freshOrder.subtotalAmount,
          discountAmount: freshOrder.discountAmount,
          selectedTicketIds: allTickets.map((t) => t.id),
          budgetRemaining: Math.max(
            1,
            freshOrder.subtotalAmount - freshOrder.discountAmount,
          ),
        }).map((a) => [a.ticketId, a.amount]),
      );

      // Pick only the minimal prefix of candidate tickets covering unreflectedAmount,
      // so a partial manual PSP refund never invalidates more tickets than necessary.
      const selectedIds: string[] = [];
      let covered = 0;
      for (const id of candidateIds) {
        selectedIds.push(id);
        covered += fixedShares.get(id) ?? 0;
        if (covered >= unreflectedAmount) break;
      }

      const allocations = allocateRefundShares({
        allOrderTickets: allOrderTicketUnits,
        subtotalAmount: freshOrder.subtotalAmount,
        discountAmount: freshOrder.discountAmount,
        selectedTicketIds: selectedIds,
        budgetRemaining: unreflectedAmount,
      });
      const allocatedSum = allocations.reduce((s, a) => s + a.amount, 0);
      const finalAmount = allocatedSum > 0 ? allocatedSum : unreflectedAmount;

      const reconKey = `psp-refund:${payment.id}:${sha256(
        `${webhookEventId ?? params.detailsTxId}:${Math.floor(params.pspRefundedTotal)}`,
      ).slice(0, 32)}`;

      let reconRefund = await tx.refund.findUnique({
        where: { idempotencyKey: reconKey },
      });
      if (!reconRefund) {
        reconRefund = await tx.refund.create({
          data: {
            orderId: order.id,
            paymentId: payment.id,
            amount: finalAmount,
            currency: freshPayment.currency,
            reason: "Remboursement effectué directement auprès du fournisseur de paiement (PSP)",
            status: RefundStatus.INITIATED,
            idempotencyKey: reconKey,
            refundTickets:
              allocatedSum > 0
                ? {
                    create: allocations.map((a) => ({
                      ticketId: a.ticketId,
                      amount: a.amount,
                    })),
                  }
                : undefined,
          },
        });
        this.logger.warn(
          `Remboursement PSP externe réconcilié: paymentId=${payment.id} montant=${finalAmount} XOF`,
        );
      }
      await this.applyRefundSucceededInTx(tx, reconRefund.id, undefined, {
        source: params.source,
      });
    }

    const refreshedOrder = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    await this.markWebhookProcessed(tx, webhookEventId, {
      apiVerified: true,
      paymentId: payment.id,
    });
    return {
      outcome: 'REFUND_SYNCHRONIZED',
      orderStatus: refreshedOrder.status,
    };
  }

  private async markRefundFailed(
    refundId: string,
    message: string,
  ): Promise<boolean> {
    return this.prisma.withTransaction(
      async (tx) => {
        const initial = await tx.refund.findUnique({
          where: { id: refundId },
          select: { orderId: true },
        });
        if (!initial) return false;
        await tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "Order" WHERE "id" = ${initial.orderId}::uuid FOR UPDATE
        `);
        const updated = await tx.refund.updateMany({
          where: {
            id: refundId,
            status: { in: [RefundStatus.INITIATED, RefundStatus.PENDING] },
          },
          data: {
            status: RefundStatus.FAILED,
            failureMessage: message.slice(0, 500),
          },
        });
        if (updated.count !== 1) return false;
        await tx.refundTicket.updateMany({
          where: { refundId, releasedAt: null },
          data: { releasedAt: new Date() },
        });
        return true;
      },
      { timeoutMs: 15_000, maxWaitMs: 15_000 },
    );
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
