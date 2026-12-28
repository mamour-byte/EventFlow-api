import { createHash } from 'node:crypto';
import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.validation';
import { getPaymentOptions } from '../../../config/payment.config';
import type {
  CreateChargeInput,
  CreateChargeResult,
  PaymentGateway,
  ProviderTransactionDetails,
  RefundInput,
  RefundResult,
  RefundStatusResult,
} from '../payment-gateway.port';
import { BictorysClient } from './bictorys.client';
import {
  buildChargeBody,
  mapMethodToBictorysPaymentType,
  mapTransactionResponse,
} from './bictorys.mapper';

@Injectable()
export class BictorysGateway implements PaymentGateway {
  readonly driver = 'bictorys' as const;
  private readonly client: BictorysClient;

  constructor(config: ConfigService<Env, true>) {
    const options = getPaymentOptions(config);
    this.client = new BictorysClient({
      baseUrl: options.bictoryBaseUrl,
      apiKey: options.bictoryApiKey,
      timeoutMs: 15_000,
    });
  }

  async createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    let paymentType: string;
    try {
      paymentType = mapMethodToBictorysPaymentType(input.method);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Méthode de paiement non supportée',
      );
    }

    const { data } = await this.client.createCharge(
      paymentType,
      buildChargeBody(input),
    );

    // 201 ConfirmationLinkObject -> transactionId; 202 CheckoutLinkObject -> chargeId
    const transactionId =
      typeof data.transactionId === 'string'
        ? data.transactionId
        : typeof data.chargeId === 'string'
          ? data.chargeId
          : null;

    if (!transactionId) {
      throw new Error(
        'Réponse Bictorys inattendue: transactionId et chargeId absents.',
      );
    }

    const link = typeof data.link === 'string' ? data.link : null;
    const message = typeof data.message === 'string' ? data.message : null;
    const qrCode = typeof data.qrCode === 'string' ? data.qrCode : null;

    return {
      providerTransactionId: transactionId,
      checkoutUrl: link,
      qrCode,
      instructions:
        message ??
        (link
          ? `Finalisez votre paiement ${input.method} via le lien de paiement.`
          : 'Confirmez la demande de paiement sur votre téléphone Mobile Money.'),
      raw: data,
    };
  }

  async getTransaction(
    transactionId: string,
  ): Promise<ProviderTransactionDetails> {
    const raw = await this.client.getTransaction(transactionId);
    return mapTransactionResponse(raw);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // Bictorys PUT /transactions/{transactionId}/refund:
    // - no body, 202 Accepted (asynchronous), refunds the transaction on the PSP side.
    // - `refund` always returns 'pending' here; SUCCEEDED is only applied after
    //   server-to-server verification (webhook `refunded` or reconciliation getTransaction).
    const { status, data } = await this.client.refundTransaction(
      input.providerTransactionId,
      input.idempotencyKey,
    );

    const digest = createHash('sha256')
      .update(input.idempotencyKey, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const base = input.providerTransactionId.slice(0, 150);
    const providerRefundId = `${base}:refund:${digest}`;

    return {
      providerRefundId,
      status: 'pending',
      raw: {
        httpStatus: status,
        accepted: true,
        transactionId: input.providerTransactionId,
        amount: input.amount,
        currency: input.currency,
        ...(Object.keys(data).length > 0 ? { response: data } : {}),
      },
    };
  }

  async getRefund(input: RefundInput): Promise<RefundStatusResult> {
    const details = await this.getTransaction(input.providerTransactionId);
    const raw = details.raw;
    const refundedAmountRaw = Number(raw.refundedAmount ?? 0);
    const explicitlyRefunded =
      details.status === 'refunded' ||
      raw.isRefunded === true ||
      (typeof raw.refundedAt === 'string' && raw.refundedAt.length > 0) ||
      (Number.isFinite(refundedAmountRaw) &&
        refundedAmountRaw > 0 &&
        refundedAmountRaw >= input.amount);

    return {
      status: explicitlyRefunded ? 'succeeded' : 'pending',
      amount: explicitlyRefunded
        ? Number.isFinite(refundedAmountRaw) && refundedAmountRaw > 0
          ? refundedAmountRaw
          : input.amount
        : null,
      raw: details.raw,
    };
  }
}
