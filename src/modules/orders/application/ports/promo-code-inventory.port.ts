import type { PromoDiscountType } from '../../../../generated/prisma/client.js';
import type { TransactionContext } from '../../../../infrastructure/database/prisma.service';

export const PROMO_CODE_INVENTORY_PORT = Symbol('PROMO_CODE_INVENTORY_PORT');

export interface ReservedPromoCode {
  id: string;
  code: string;
  discountType: PromoDiscountType;
  discountValue: number;
}

export interface ReservePromoCodeInput {
  eventId: string;
  /** Normalized (trimmed, uppercase) promo code. */
  code: string;
  now: Date;
}

/**
 * Quota semantics:
 * - Reserved atomically at order creation (while the order is PENDING_PAYMENT).
 * - Released ONLY on an effective PENDING_PAYMENT -> EXPIRED | CANCELLED transition.
 * - Never released on PAID (consumed for good).
 */
export interface PromoCodeInventoryPort {
  reserveRedemption(
    tx: TransactionContext,
    input: ReservePromoCodeInput,
  ): Promise<ReservedPromoCode | null>;

  releaseRedemption(
    tx: TransactionContext,
    promoCodeId: string,
  ): Promise<void>;
}
