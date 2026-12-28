import type { PaymentMethod } from '../../../generated/prisma/client.js';
import type {
  CreateChargeInput,
  ProviderTransactionDetails,
  ProviderTransactionStatus,
} from '../payment-gateway.port';

export function mapMethodToBictorysPaymentType(method: PaymentMethod): string {
  switch (method) {
    case 'WAVE':
      return 'wave_money';
    case 'ORANGE_MONEY':
      return 'orange_money';
    case 'FREE_MONEY':
      return 'free_money';
    default:
      throw new Error(
        `Moyen de paiement non supporté par /charges Mobile Money: ${method}`,
      );
  }
}

export function mapPspNameToPaymentMethod(
  pspName: string | null | undefined,
): PaymentMethod | null {
  switch ((pspName ?? '').toLowerCase()) {
    case 'wave_money':
    case 'wave':
      return 'WAVE';
    case 'orange_money':
    case 'orange':
      return 'ORANGE_MONEY';
    case 'free_money':
      return 'FREE_MONEY';
    case 'card':
      return 'CARD';
    case '':
      return null;
    default:
      return 'OTHER';
  }
}

export function mapBictorysStatus(
  rawStatus: string | null | undefined,
): ProviderTransactionStatus {
  switch ((rawStatus ?? '').trim().toLowerCase()) {
    case 'succeeded':
    case 'authorized':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'reversed':
      return 'refunded';
    case 'pending':
    case 'processing':
    default:
      return 'pending';
  }
}

export function buildChargeBody(input: CreateChargeInput): Record<string, unknown> {
  const customerObject: Record<string, unknown> = {
    name: input.customer.name,
    email: input.customer.email,
    country: 'SN',
    locale: 'fr-FR',
  };
  if (input.customer.phone) {
    customerObject.phone = input.customer.phone;
  }

  return {
    amount: input.amount,
    currency: input.currency,
    country: 'SN',
    merchantReference: input.paymentId,
    paymentReference: `${input.orderReference}_${input.paymentId.slice(0, 8)}`,
    customerObject,
    orderDetails: input.orderItems.map((item) => ({
      name: item.name,
      price: item.unitPrice,
      quantity: item.quantity,
      totalPrice: item.unitPrice * item.quantity,
    })),
    // successRedirectUrl / errorRedirectUrl are intentionally omitted:
    // Bictorys requires https:// redirect URLs, and sandbox Mobile Money does not call them.
  };
}

export function mapTransactionResponse(
  raw: Record<string, unknown>,
): ProviderTransactionDetails {
  const amount = Number(raw.amount ?? 0);
  const merchantFees = Number(raw.merchantFees ?? 0);
  return {
    transactionId:
      typeof raw.id === 'string' || typeof raw.id === 'number'
        ? String(raw.id)
        : '',
    status: mapBictorysStatus(typeof raw.status === 'string' ? raw.status : ''),
    amount: Number.isFinite(amount) ? Math.round(amount) : 0,
    merchantFees: Number.isFinite(merchantFees) ? Math.round(merchantFees) : 0,
    currency:
      typeof raw.currency === 'string' ? raw.currency.toUpperCase() : '',
    merchantReference:
      typeof raw.merchantReference === 'string' ? raw.merchantReference : null,
    paymentReference:
      typeof raw.paymentReference === 'string' ? raw.paymentReference : null,
    method: mapPspNameToPaymentMethod(
      typeof raw.pspName === 'string' ? raw.pspName : null,
    ),
    raw,
  };
}
