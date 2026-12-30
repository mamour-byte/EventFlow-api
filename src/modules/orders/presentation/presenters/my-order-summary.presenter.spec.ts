import { OrderStatus } from '../../../../generated/prisma/client.js';
import { OrderEntity } from '../../domain/entities/order.entity';
import { MyOrderSummaryPresenter } from './my-order-summary.presenter';

describe('MyOrderSummaryPresenter', () => {
  it('maps the domain entity to a strict DTO without secrets', () => {
    const order = new OrderEntity({
      id: '11111111-1111-4111-8111-111111111111',
      reference: 'EF-2026-0001',
      eventId: '22222222-2222-4222-8222-222222222222',
      buyerName: 'Awa Diop',
      buyerEmail: 'awa@example.sn',
      buyerPhone: null,
      status: OrderStatus.PAID,
      currency: 'XOF',
      subtotalAmount: 10_000,
      discountAmount: 0,
      commissionAmount: 500,
      feeAmount: 0,
      totalAmount: 10_000,
      idempotencyKey: 'idem-1',
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
      paidAt: new Date('2026-12-30T00:00:00.000Z'),
      cancelledAt: null,
      createdAt: new Date('2026-12-29T00:00:00.000Z'),
      updatedAt: new Date('2026-12-30T00:00:00.000Z'),
      items: [],
    });

    const dto = MyOrderSummaryPresenter.toHttp(order);
    expect(dto.reference).toBe('EF-2026-0001');
    expect(dto.totalAmount).toBe(10_000);
    expect(dto.createdAt).toBe('2026-12-29T00:00:00.000Z');
    expect(JSON.stringify(dto)).not.toContain('accessTokenHash');
    expect(JSON.stringify(dto)).not.toContain('idempotencyKey');
  });
});
