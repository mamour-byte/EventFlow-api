import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  CreateChargeInput,
  CreateChargeResult,
  PaymentGateway,
  ProviderTransactionDetails,
  ProviderTransactionStatus,
  RefundInput,
  RefundResult,
} from '../payment-gateway.port';

interface FakeTransactionRecord {
  details: ProviderTransactionDetails;
  paymentId: string;
  orderReference: string;
}

/**
 * Local deterministic payment simulator.
 * Selected ONLY when PAYMENT_DRIVER=fake (Zod forbids this driver in production).
 * getTransaction() reflects the simulated outcome so the webhook server-to-server
 * verification flow runs against realistic state.
 */
@Injectable()
export class FakePaymentGateway implements PaymentGateway {
  readonly driver = 'fake' as const;
  private readonly transactions = new Map<string, FakeTransactionRecord>();

  createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    const transactionId = `fake-tx-${randomUUID()}`;
    const record: FakeTransactionRecord = {
      paymentId: input.paymentId,
      orderReference: input.orderReference,
      details: {
        transactionId,
        status: 'pending',
        amount: input.amount,
        merchantFees: 0,
        currency: input.currency,
        merchantReference: input.paymentId,
        paymentReference: `${input.orderReference}_${input.paymentId.slice(0, 8)}`,
        method: input.method,
        raw: {
          id: transactionId,
          amount: input.amount,
          currency: input.currency,
          merchantReference: input.paymentId,
          pspName: input.method,
        },
      },
    };
    this.transactions.set(transactionId, record);

    return Promise.resolve({
      providerTransactionId: transactionId,
      checkoutUrl: `http://localhost:3000/api/v1/dev/payments/${input.paymentId}/simulate`,
      qrCode: null,
      instructions: `[FAKE] Simulation Mobile Money (${input.method}). Utilisez POST /api/v1/dev/payments/${input.paymentId}/simulate pour valider.`,
      raw: {
        transactionId,
        paymentId: input.paymentId,
        driver: 'fake',
      },
    });
  }

  getTransaction(transactionId: string): Promise<ProviderTransactionDetails> {
    const record = this.transactions.get(transactionId);
    if (!record) {
      return Promise.reject(
        new Error(`FakePaymentGateway: transaction inconnue ${transactionId}`),
      );
    }
    return Promise.resolve({
      ...record.details,
      raw: { ...record.details.raw, status: record.details.status },
    });
  }

  simulateOutcome(
    transactionId: string,
    outcome: ProviderTransactionStatus,
  ): ProviderTransactionDetails {
    const record = this.transactions.get(transactionId);
    if (!record) {
      throw new Error(`FakePaymentGateway: transaction inconnue ${transactionId}`);
    }
    record.details = {
      ...record.details,
      status: outcome,
      raw: {
        ...record.details.raw,
        status: outcome,
      },
    };
    return this.getTransactionSync(transactionId);
  }

  findTransactionIdByPaymentId(paymentId: string): string | null {
    for (const [txId, record] of this.transactions.entries()) {
      if (record.paymentId === paymentId) return txId;
    }
    return null;
  }

  refund(input: RefundInput): Promise<RefundResult> {
    return Promise.resolve({
      providerRefundId: `fake-refund-${randomUUID()}`,
      status: 'succeeded',
      raw: {
        refundedTransactionId: input.providerTransactionId,
        amount: input.amount,
        currency: input.currency,
        reason: input.reason,
      },
    });
  }

  private getTransactionSync(
    transactionId: string,
  ): ProviderTransactionDetails {
    const record = this.transactions.get(transactionId)!;
    return { ...record.details, raw: { ...record.details.raw } };
  }
}
