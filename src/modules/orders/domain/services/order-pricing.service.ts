import { HttpStatus, Injectable } from '@nestjs/common';
import { PromoDiscountType } from '../../../../generated/prisma/client.js';
import { DomainException } from '../../../../shared/errors/domain.exception';
import { Money } from '../value-objects/money.vo';

export interface PricedLineInput {
  ticketTypeId: string;
  ticketName: string;
  unitPrice: number;
  quantity: number;
  currency: string;
}

export interface PromoSnapshot {
  id: string;
  code: string;
  discountType: PromoDiscountType;
  discountValue: number;
}

export interface PricingResult {
  currency: string;
  subtotalAmount: number;
  discountAmount: number;
  commissionAmount: number;
  feeAmount: number;
  totalAmount: number;
  promoCodeId: string | null;
}

export class InvalidPromoCodeException extends DomainException {
  readonly code = 'INVALID_PROMO_CODE';
  readonly status = HttpStatus.BAD_REQUEST;

  constructor(message = 'Code promotionnel invalide ou inutilisable.') {
    super(message);
  }
}

@Injectable()
export class OrderPricingService {
  priceOrder(
    lines: PricedLineInput[],
    promo?: PromoSnapshot | null,
    commissionRateBps = 0,
  ): PricingResult {
    if (lines.length === 0) {
      throw new Error('Une commande doit contenir au moins une ligne.');
    }

    const currencies = new Set(lines.map((l) => l.currency.toUpperCase()));
    if (currencies.size !== 1) {
      throw new Error('Tous les billets d\'une commande doivent partager la même devise.');
    }
    const currency = [...currencies][0];

    let subtotal = Money.of(0, currency);
    for (const line of lines) {
      subtotal = subtotal.add(Money.of(line.unitPrice, currency).multiply(line.quantity));
    }

    let discount = Money.of(0, currency);
    let promoCodeId: string | null = null;

    if (promo) {
      promoCodeId = promo.id;
      const rawDiscount =
        promo.discountType === PromoDiscountType.PERCENTAGE
          ? Math.floor((subtotal.amount * promo.discountValue) / 100)
          : promo.discountValue;
      discount = Money.of(Math.min(subtotal.amount, Math.max(0, rawDiscount)), currency);
    }

    // Platform commission is deducted from organizer payout (not added to buyer price).
    // Snapshot computed on net merchandise amount after discount.
    const normalizedBps = Math.max(
      0,
      Math.min(10_000, Math.trunc(commissionRateBps)),
    );
    const commission = Money.of(
      Math.floor(((subtotal.amount - discount.amount) * normalizedBps) / 10_000),
      currency,
    );

    const fee = Money.of(0, currency);
    const total = subtotal.subtract(discount).add(fee);

    return {
      currency,
      subtotalAmount: subtotal.amount,
      discountAmount: discount.amount,
      commissionAmount: commission.amount,
      feeAmount: fee.amount,
      totalAmount: total.amount,
      promoCodeId,
    };
  }
}
