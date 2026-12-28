import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../shared/errors/domain.exception';
import type { PaymentMethod } from '../../generated/prisma/client.js';

export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export type ProviderTransactionStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'refunded';

export interface CreateChargeInput {
  /** Internal UUID of our Payment row. Sent to Bictorys as merchantReference. */
  paymentId: string;
  amount: number;
  currency: string;
  method: PaymentMethod;
  orderReference: string;
  orderItems: Array<{ name: string; quantity: number; unitPrice: number }>;
  customer: {
    name: string;
    email: string;
    phone?: string | null;
  };
}

export interface CreateChargeResult {
  providerTransactionId: string;
  checkoutUrl: string | null;
  qrCode: string | null;
  instructions: string | null;
  raw: Record<string, unknown>;
}

export interface ProviderTransactionDetails {
  transactionId: string;
  status: ProviderTransactionStatus;
  /** Net merchant amount reported by Bictorys (may exclude merchantFees). */
  amount: number;
  /** merchantFees reported by Bictorys (0 when unknown). */
  merchantFees: number;
  currency: string;
  merchantReference: string | null;
  paymentReference: string | null;
  method: PaymentMethod | null;
  raw: Record<string, unknown>;
}

export interface RefundInput {
  paymentId: string;
  providerTransactionId: string;
  amount: number;
  currency: string;
  reason: string;
  idempotencyKey: string;
}

export interface RefundResult {
  providerRefundId: string;
  status: 'pending' | 'succeeded';
  raw: Record<string, unknown>;
}

export interface RefundStatusResult {
  status: 'pending' | 'succeeded' | 'failed';
  providerRefundId?: string | null;
  amount?: number | null;
  raw: Record<string, unknown>;
}

export interface PaymentGateway {
  readonly driver: 'fake' | 'bictorys';
  createCharge(input: CreateChargeInput): Promise<CreateChargeResult>;
  getTransaction(transactionId: string): Promise<ProviderTransactionDetails>;
  refund(input: RefundInput): Promise<RefundResult>;
  /** Optional provider-side lookup used by refund reconciliation. */
  getRefund?(input: RefundInput): Promise<RefundStatusResult>;
}

export class PaymentProviderException extends DomainException {
  readonly code: string;
  readonly status: HttpStatus;
  readonly isRetryable: boolean;
  readonly httpStatusFromProvider?: number;

  constructor(
    message: string,
    options: {
      code?: string;
      status?: HttpStatus;
      isRetryable?: boolean;
      httpStatusFromProvider?: number;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message, options.details);
    this.code = options.code ?? 'PAYMENT_PROVIDER_ERROR';
    this.status = options.status ?? HttpStatus.BAD_GATEWAY;
    this.isRetryable = options.isRetryable ?? false;
    this.httpStatusFromProvider = options.httpStatusFromProvider;
  }
}
