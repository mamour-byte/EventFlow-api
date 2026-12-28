import { PromoDiscountType } from '../../../../generated/prisma/client.js';
import { OrderPricingService } from './order-pricing.service';

describe('OrderPricingService', () => {
  const service = new OrderPricingService();
  const lines = [
    {
      ticketTypeId: 'tt-1',
      ticketName: 'Standard',
      unitPrice: 10_000,
      quantity: 3,
      currency: 'XOF',
    },
    {
      ticketTypeId: 'tt-2',
      ticketName: 'VIP',
      unitPrice: 25_000,
      quantity: 1,
      currency: 'XOF',
    },
  ];

  it('calcule le sous-total à partir des prix serveur et applique un pourcentage entier (floor)', () => {
    const base = service.priceOrder(lines);
    expect(base.subtotalAmount).toBe(55_000);
    expect(base.discountAmount).toBe(0);
    expect(base.totalAmount).toBe(55_000);
    expect(base.promoCodeId).toBeNull();

    const discounted = service.priceOrder(lines, {
      id: 'promo-1',
      code: 'PROMO15',
      discountType: PromoDiscountType.PERCENTAGE,
      discountValue: 15,
    });
    expect(discounted.discountAmount).toBe(8_250);
    expect(discounted.totalAmount).toBe(46_750);
    expect(discounted.promoCodeId).toBe('promo-1');
  });

  it('plafonne une réduction fixe au montant du sous-total (total jamais négatif)', () => {
    const result = service.priceOrder(lines, {
      id: 'promo-2',
      code: 'BIG',
      discountType: PromoDiscountType.FIXED_AMOUNT,
      discountValue: 1_000_000,
    });
    expect(result.discountAmount).toBe(55_000);
    expect(result.totalAmount).toBe(0);
  });

  it('calcule la commission sur (subtotal - discount) en bps sans modifier totalAmount ni feeAmount', () => {
    // subtotal 55 000, promo 15% -> discount 8 250, net 46 750.
    const result = service.priceOrder(
      lines,
      {
        id: 'promo-3',
        code: 'P15',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 15,
      },
      500,
    );
    expect(result.subtotalAmount).toBe(55_000);
    expect(result.discountAmount).toBe(8_250);
    expect(result.commissionAmount).toBe(Math.floor((46_750 * 500) / 10_000)); // 2337 (floor de 2337.5)
    expect(result.feeAmount).toBe(0);
    expect(result.totalAmount).toBe(46_750);
  });

  it('borne les bps de commission dans [0, 10000] avec troncature entière', () => {
    expect(service.priceOrder(lines, null, -250).commissionAmount).toBe(0);
    expect(service.priceOrder(lines, null, 20_000).commissionAmount).toBe(55_000);
    // 333.9 tronqué à 333 bps : floor(55000 * 333 / 10000) = 1831
    expect(service.priceOrder(lines, null, 333.9).commissionAmount).toBe(
      Math.floor((55_000 * 333) / 10_000),
    );
    expect(service.priceOrder(lines).commissionAmount).toBe(0);
  });

  it('une promo à 100% donne totalAmount = 0 et commissionAmount = 0 même avec commission configurée', () => {
    const result = service.priceOrder(
      lines,
      {
        id: 'promo-free',
        code: 'GRATUIT',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 100,
      },
      500,
    );
    expect(result.discountAmount).toBe(55_000);
    expect(result.totalAmount).toBe(0);
    expect(result.commissionAmount).toBe(0);
    expect(result.feeAmount).toBe(0);
  });

  it('refuse une commande vide ou des devises mélangées', () => {
    expect(() => service.priceOrder([])).toThrow();
    expect(() =>
      service.priceOrder([
        ...lines,
        {
          ticketTypeId: 'tt-usd',
          ticketName: 'USD',
          unitPrice: 10,
          quantity: 1,
          currency: 'USD',
        },
      ]),
    ).toThrow();
  });
});
