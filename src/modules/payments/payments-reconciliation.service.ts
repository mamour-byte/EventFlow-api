import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  PaymentStatus,
  RefundStatus,
  WebhookStatus,
} from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { PaymentsService } from './payments.service';

const STALE_PAYMENT_MINUTES = 3;
const BATCH_LIMIT = 20;

@Injectable()
export class PaymentsReconciliationService {
  private readonly logger = new Logger(PaymentsReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'payments-reconciliation' })
  async runScheduled(): Promise<void> {
    if (this.config.get('NODE_ENV', { infer: true }) === 'test') return;
    await this.reconcileNow();
  }

  /**
   * Safe to call from multiple instances: every state transition is guarded
   * by Order row locks + idempotency keys. Network calls run outside DB locks.
   */
  async reconcileNow(): Promise<{
    paymentsChecked: number;
    refundsChecked: number;
    webhooksRetried: number;
  }> {
    const now = new Date();
    const staleBefore = new Date(
      now.getTime() - STALE_PAYMENT_MINUTES * 60_000,
    );

    const stalePayments = await this.prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.INITIATED, PaymentStatus.PENDING] },
        providerTransactionId: { not: null },
        initiatedAt: { lte: staleBefore },
      },
      orderBy: { initiatedAt: 'asc' },
      take: BATCH_LIMIT,
      select: { id: true },
    });

    for (const payment of stalePayments) {
      try {
        await this.paymentsService.reconcilePayment(payment.id);
      } catch (error) {
        this.logger.warn(
          `Réconciliation paiement ${payment.id} échouée: ${error instanceof Error ? error.message : 'erreur'}`,
        );
      }
    }

    const staleRefunds = await this.prisma.refund.findMany({
      where: {
        OR: [
          { status: RefundStatus.PENDING },
          {
            status: RefundStatus.INITIATED,
            createdAt: { lte: staleBefore },
          },
        ],
        payment: { providerTransactionId: { not: null } },
      },
      orderBy: { createdAt: 'asc' },
      take: BATCH_LIMIT,
      select: { id: true },
    });

    for (const refund of staleRefunds) {
      try {
        await this.paymentsService.reconcileRefund(refund.id);
      } catch (error) {
        this.logger.warn(
          `Réconciliation remboursement ${refund.id} échouée: ${error instanceof Error ? error.message : 'erreur'}`,
        );
      }
    }

    const retryableEvents = await this.prisma.webhookEvent.findMany({
      where: {
        status: WebhookStatus.FAILED,
        secretVerified: true,
        attempts: { lt: 20 },
        nextRetryAt: { not: null, lte: now },
      },
      orderBy: { nextRetryAt: 'asc' },
      take: BATCH_LIMIT,
      select: { id: true },
    });

    for (const event of retryableEvents) {
      try {
        await this.paymentsService.processWebhookEvent(event.id);
      } catch (error) {
        this.logger.warn(
          `Reprise webhook ${event.id} échouée: ${error instanceof Error ? error.message : 'erreur'}`,
        );
      }
    }

    return {
      paymentsChecked: stalePayments.length,
      refundsChecked: staleRefunds.length,
      webhooksRetried: retryableEvents.length,
    };
  }
}
