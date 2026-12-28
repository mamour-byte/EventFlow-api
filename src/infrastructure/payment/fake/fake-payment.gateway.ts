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
  RefundStatusResult,
} from '../payment-gateway.port';

interface FakeTransactionRecord {
  details: ProviderTransactionDetails;
  paymentId: string;
  orderReference: string;
  refundedAmount: number;
}

interface FakeRefundRecord {
  idempotencyKey: string;
  providerRefundId: string;
  input: RefundInput;
  status: 'succeeded' | 'pending' | 'failed';
  appliedToTransaction: boolean;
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
  private readonly refunds = new Map<string, FakeRefundRecord>();
  private defaultRefundOutcome: 'succeeded' | 'pending' = 'succeeded';

  createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    const transactionId = `fake-tx-${randomUUID()}`;
    const record: FakeTransactionRecord = {
      paymentId: input.paymentId,
      orderReference: input.orderReference,
      refundedAmount: 0,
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
          refundedAmount: 0,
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
    return Promise.resolve(this.getTransactionSync(transactionId));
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
        refundedAmount: record.refundedAmount,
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

  /** Configures the outcome returned by subsequent refund() calls. */
  setRefundOutcome(outcome: 'succeeded' | 'pending'): void {
    this.defaultRefundOutcome = outcome;
  }

  refund(input: RefundInput): Promise<RefundResult> {
    const existing = this.refunds.get(input.idempotencyKey);
    if (existing) {
      return Promise.resolve({
        providerRefundId: existing.providerRefundId,
        status: existing.status === 'succeeded' ? 'succeeded' : 'pending',
        raw: this.refundRaw(existing),
      });
    }

    const txRecord = this.findTransactionRecord(input.providerTransactionId);
    const outcome = this.defaultRefundOutcome;
    const record: FakeRefundRecord = {
      idempotencyKey: input.idempotencyKey,
      providerRefundId: `fake-refund-${randomUUID()}`,
      input: { ...input },
      status: outcome,
      appliedToTransaction: false,
    };

    if (outcome === 'succeeded') {
      this.applyRefundToTransaction(record, txRecord);
    }

    this.refunds.set(record.idempotencyKey, record);

    return Promise.resolve({
      providerRefundId: record.providerRefundId,
      status: record.status === 'succeeded' ? 'succeeded' : 'pending',
      raw: this.refundRaw(record),
    });
  }

  getRefund(input: RefundInput): Promise<RefundStatusResult> {
    const record = this.refunds.get(input.idempotencyKey);
    if (!record) {
      return Promise.resolve({
        status: 'pending',
        providerRefundId: null,
        amount: null,
        raw: { known: false, idempotencyKey: input.idempotencyKey },
      });
    }
    return Promise.resolve({
      status: record.status,
      providerRefundId: record.providerRefundId,
      amount: record.input.amount,
      raw: this.refundRaw(record),
    });
  }

  /** Simulates an asynchronous PSP refund webhook arriving after a pending response. */
  completeRefund(
    idempotencyKey: string,
    outcome: 'succeeded' | 'failed' = 'succeeded',
  ): boolean {
    const record = this.refunds.get(idempotencyKey);
    if (!record) return false;
    if (record.status === 'succeeded') return true;

    record.status = outcome;
    if (outcome === 'succeeded') {
      const txRecord = this.findTransactionRecord(
        record.input.providerTransactionId,
      );
      this.applyRefundToTransaction(record, txRecord);
    }
    return true;
  }

  simulateManualRefund(
    transactionId: string,
    amount?: number,
  ): ProviderTransactionDetails {
    const record = this.transactions.get(transactionId);
    if (!record) {
      throw new Error(`FakePaymentGateway: transaction inconnue ${transactionId}`);
    }
    record.refundedAmount = amount ?? record.details.amount;
    const full = record.refundedAmount >= record.details.amount;
    record.details = {
      ...record.details,
      status: full ? 'refunded' : 'succeeded',
      raw: {
        ...record.details.raw,
        status: full ? 'reversed' : record.details.status,
        refundedAmount: record.refundedAmount,
      },
    };
    return this.getTransactionSync(transactionId);
  }

  private findTransactionRecord(
    providerTransactionId: string,
  ): FakeTransactionRecord {
    const record = this.transactions.get(providerTransactionId);
    if (!record) {
      throw new Error(
        `FakePaymentGateway: transaction inconnue ${providerTransactionId}`,
      );
    }
    return record;
  }

  private applyRefundToTransaction(
    refund: FakeRefundRecord,
    txRecord: FakeTransactionRecord,
  ): void {
    if (refund.appliedToTransaction) return;
    refund.appliedToTransaction = true;
    txRecord.refundedAmount += refund.input.amount;

    // Only a FULL refund flips the payment transaction itself to refunded.
    if (txRecord.refundedAmount >= txRecord.details.amount && txRecord.details.amount > 0) {
      txRecord.details = {
        ...txRecord.details,
        status: 'refunded',
      };
    }
    txRecord.details = {
      ...txRecord.details,
      raw: {
        ...txRecord.details.raw,
        status: txRecord.details.status === 'refunded' ? 'reversed' : txRecord.details.status,
        refundedAmount: txRecord.refundedAmount,
      },
    };
  }

  private refundRaw(record: FakeRefundRecord): Record<string, unknown> {
    return {
      refundedTransactionId: record.input.providerTransactionId,
      providerRefundId: record.providerRefundId,
      amount: record.input.amount,
      currency: record.input.currency,
      reason: record.input.reason,
      status: record.status,
    };
  }

  private getTransactionSync(
    transactionId: string,
  ): ProviderTransactionDetails {
    const record = this.transactions.get(transactionId)!;
    return {
      ...record.details,
      raw: {
        ...record.details.raw,
        status: record.details.status === 'refunded' ? 'reversed' : record.details.status,
        refundedAmount: record.refundedAmount,
      },
    };
  }
}
