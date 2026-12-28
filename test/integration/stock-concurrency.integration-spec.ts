import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  postOrder,
  resetDatabase,
} from './helpers';

describe('Concurrence de stock sur POST /api/v1/orders (PostgreSQL réel)', () => {
  let ctx: TestAppContext;

  beforeAll(async () => {
    ctx = await bootstrapTestApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  it('stock 10, 50 achats simultanés (qty 1) -> exactement 10 réussissent, 40 reçoivent 409 INSUFFICIENT_STOCK, jamais de survente', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });

    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        postOrder(ctx.server, {
          eventId: fixture.eventId,
          ticketTypeId: fixture.standardTicketTypeId,
          quantity: 1,
          buyerEmail: `acheteur-${i}-${randomUUID()}@example.sn`,
          idempotencyKey: `race-key-${i}-${randomUUID()}`,
        }),
      ),
    );

    const created = results.filter((r) => r.status === 201);
    const conflicted = results.filter((r) => r.status === 409);
    const otherStatuses = results.filter(
      (r) => r.status !== 201 && r.status !== 409,
    );

    expect(otherStatuses).toHaveLength(0);
    expect(created).toHaveLength(10);
    expect(conflicted).toHaveLength(40);
    for (const res of conflicted) {
      expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    }

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(10);
    expect(tt.quantitySold).toBe(0);
    expect(tt.quantitySold + tt.quantityReserved).toBeLessThanOrEqual(
      tt.quantityTotal,
    );

    const orders = await ctx.prisma.order.findMany();
    expect(orders).toHaveLength(10);
    for (const o of orders) {
      expect(o.status).toBe('PENDING_PAYMENT');
    }

    const payments = await ctx.prisma.payment.findMany();
    expect(payments).toHaveLength(10);
  }, 60_000);

  it('concurrence multi-articles (Standard + VIP) triés en ordre canonique -> pas de deadlock ni survente', async () => {
    const fixture = await createEventFixture(ctx.prisma, {
      standardStock: 10,
      vipStock: 4,
    });
    expect(fixture.vipTicketTypeId).not.toBeNull();
    const vipId = fixture.vipTicketTypeId!;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        request(ctx.server)
          .post('/api/v1/orders')
          .send({
            eventId: fixture.eventId,
            items: [
              { ticketTypeId: fixture.standardTicketTypeId, quantity: 2 },
              { ticketTypeId: vipId, quantity: 2 },
            ],
            buyerName: 'Client Multi',
            buyerEmail: `multi-${i}-${randomUUID()}@example.sn`,
            method: 'ORANGE_MONEY',
          }),
      ),
    );

    const ok = results.filter((r) => r.status === 201);
    const conflict = results.filter((r) => r.status === 409);
    expect(results.filter((r) => r.status !== 201 && r.status !== 409)).toHaveLength(0);
    expect(ok).toHaveLength(2);
    expect(conflict).toHaveLength(10);
    for (const r of conflict) {
      expect(r.body.code).toBe('INSUFFICIENT_STOCK');
    }

    const ttStandard = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    const ttVip = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: vipId },
    });
    expect(ttVip.quantityReserved).toBe(4);
    expect(ttStandard.quantityReserved).toBe(4);

    for (const r of ok) {
      expect(r.body.totalAmount).toBe(70_000);
      expect(r.body.subtotalAmount).toBe(70_000);
    }
  }, 60_000);
});
