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
