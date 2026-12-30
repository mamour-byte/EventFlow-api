import {
  Body,
  ConflictException,
  Controller,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '@nestjs/authentication';
import { ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import { getPaymentOptions } from '../../config/payment.config';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import {
  PAYMENT_GATEWAY,
} from '../../infrastructure/payment/payment-gateway.port';
import type { PaymentGateway } from '../../infrastructure/payment/payment-gateway.port';
import { FakePaymentGateway } from '../../infrastructure/payment/fake/fake-payment.gateway';
import { OutboxWorker } from '../../infrastructure/queue/outbox.worker';
import { PaymentsService } from './payments.service';
import type { WebhookHandleResult } from './payments.service';

export const simulatePaymentSchema = z
  .object({
    outcome: z
      .enum(['succeeded', 'failed', 'pending', 'cancelled'])
      .default('succeeded'),
  })
  .strict();

export type SimulatePaymentDto = z.infer<typeof simulatePaymentSchema>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@ApiExcludeController()
@Controller('dev/payments')
export class DevPaymentsController {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly outboxWorker: OutboxWorker,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  /**
   * Local-only simulator. Hard-disabled with HTTP 404 unless PAYMENT_DRIVER=fake
   * (Zod config schema already forbids PAYMENT_DRIVER=fake in production).
   */
  @Post(':paymentId/simulate')
  @Public()
  @HttpCode(200)
  @SkipThrottle()
  async simulate(
    @Param('paymentId') paymentId: string,
    @Body({ schema: simulatePaymentSchema }) body: SimulatePaymentDto,
  ): Promise<Record<string, unknown>> {
    const options = getPaymentOptions(this.config);
    if (options.driver !== 'fake' || !(this.gateway instanceof FakePaymentGateway)) {
      throw new NotFoundException('Ressource introuvable.');
    }

    const payment = await this.prisma.payment.findFirst({
      where: UUID_RE.test(paymentId)
        ? { OR: [{ id: paymentId }, { providerTransactionId: paymentId }] }
        : { providerTransactionId: paymentId },
    });
    if (!payment) {
      throw new NotFoundException({
        code: 'PAYMENT_NOT_FOUND',
        message: 'Paiement introuvable.',
      });
    }

    const txId =
      this.gateway.findTransactionIdByPaymentId(payment.id) ??
      payment.providerTransactionId;
    if (!txId) {
      throw new ConflictException({
        code: 'PAYMENT_NOT_INITIATED',
        message:
          'Aucune transaction fournisseur associée à ce paiement (initiation échouée ?).',
      });
    }

    const txDetails = this.gateway.simulateOutcome(txId, body.outcome);
    const webhookPayload = {
      id: txId,
      type: 'payment',
      status: body.outcome,
      amount: txDetails.amount + txDetails.merchantFees,
      currency: txDetails.currency,
      paymentReference: txDetails.paymentReference,
      merchantReference: payment.id,
    };

    const webhookResult: WebhookHandleResult =
      await this.paymentsService.handleBictorysWebhook(
        options.bictoryWebhookSecret,
        webhookPayload,
      );

    // In fake mode only, drain Outbox synchronously so PDF tickets and dev emails
    // exist before the caller's curl/test continues.
    await this.outboxWorker.drain(30);

    const refreshedOrder = await this.prisma.order.findUnique({
      where: { id: payment.orderId },
    });
    const refreshedPayment = await this.prisma.payment.findUnique({
      where: { id: payment.id },
    });
    const tickets = await this.prisma.ticket.findMany({
      where: { orderItem: { orderId: payment.orderId } },
      orderBy: { publicCode: 'asc' },
      select: {
        id: true,
        publicCode: true,
        status: true,
        pdfStorageKey: true,
      },
    });

    return {
      order: refreshedOrder
        ? {
            id: refreshedOrder.id,
            reference: refreshedOrder.reference,
            status: refreshedOrder.status,
            totalAmount: refreshedOrder.totalAmount,
            currency: refreshedOrder.currency,
          }
        : null,
      payment: refreshedPayment
        ? {
            id: refreshedPayment.id,
            status: refreshedPayment.status,
            method: refreshedPayment.method,
            amount: refreshedPayment.amount,
            currency: refreshedPayment.currency,
            providerTransactionId: refreshedPayment.providerTransactionId,
            checkoutUrl: refreshedPayment.checkoutUrl,
          }
        : null,
      webhook: webhookResult,
      tickets,
    };
  }
}
