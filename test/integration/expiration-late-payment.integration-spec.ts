import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  postOrder,
  resetDatabase,
} from './helpers';

describe('Expiration de commandes et paiements tardifs (stock disponible / épuisé)', () => {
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

  it('expire une commande PENDING_PAYMENT -> stock libéré, paiements EXPIRED, 2e passage idempotent, sweeper concurrent verrouillé par advisory lock', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });

    for (let i = 0; i < 5; i++) {
      await createOrderOk(ctx.server, {
        eventId: fixture.eventId,
        ticketTypeId: fixture.standardTicketTypeId,
        quantity: 1,
        idempotencyKey: `expire-${i}-${randomUUID()}`,
      });
    }

    const ttBefore = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(ttBefore.quantityReserved).toBe(5);

    // Run two sweeps concurrently in the future (past expiresAt = now + 15min).
    const future = new Date(Date.now() + 60 * 60_000);
    const [run1, run2] = await Promise.all([
      ctx.expireOrderUseCase.execute(future),
      ctx.expireOrderUseCase.execute(future),
    ]);

    expect(run1.executed !== run2.executed).toBe(true);
    const executed = run1.executed ? run1 : run2;
    expect(executed.expiredCount).toBe(5);

    const ttAfter = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(ttAfter.quantityReserved).toBe(0);

    expect(await ctx.prisma.order.count({ where: { status: 'EXPIRED' } })).toBe(5);
    expect(await ctx.prisma.payment.count({ where: { status: 'EXPIRED' } })).toBe(5);

    const second = await ctx.expireOrderUseCase.execute(future);
    expect(second).toEqual({ expiredCount: 0, executed: true });
    expect(await ctx.prisma.ticket.count()).toBe(0);
  }, 60_000);

  it('paiement tardif AVEC stock disponible -> commande récupérée PAID, stock vendu, billets et PDF émis', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 5 });
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
    });

    await ctx.expireOrderUseCase.execute(new Date(Date.now() + 60 * 60_000));

    const expiredOrder = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    expect(expiredOrder.status).toBe('EXPIRED');
    expect(
      (await ctx.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('EXPIRED');

    const sim = await request(ctx.server)
      .post(`/api/v1/dev/payments/${order.paymentId}/simulate`)
      .send({});

    expect(sim.status).toBe(200);
    expect(sim.body.order.status).toBe('PAID');
    expect(sim.body.payment.status).toBe('SUCCEEDED');
    expect(sim.body.tickets).toHaveLength(1);

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(1);
    expect(tt.quantityReserved).toBe(0);
    expect(await ctx.prisma.refund.count()).toBe(0);
    expect(await ctx.prisma.ticket.count()).toBe(1);
  }, 60_000);

  it('paiement tardif SANS stock (déjà vendu par une autre commande) -> commande A reste EXPIRED, Payment SUCCEEDED, Refund SUCCEEDED (LATE_PAYMENT_OUT_OF_STOCK), aucun billet pour A, aucun double remboursement en cas de replay', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 1 });

    const orderA = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'client-a@example.sn',
    });

    await ctx.expireOrderUseCase.execute(new Date(Date.now() + 60 * 60_000));

    const orderB = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'client-b@example.sn',
    });

    // Simulate B success (takes the single unit of stock into quantitySold).
    const simB = await request(ctx.server)
      .post(`/api/v1/dev/payments/${orderB.paymentId}/simulate`)
      .send({ outcome: 'succeeded' });
    expect(simB.status).toBe(200);
    expect(simB.body.order.status).toBe('PAID');

    // Now late payment for A arrives.
    const simA = await request(ctx.server)
      .post(`/api/v1/dev/payments/${orderA.paymentId}/simulate`)
      .send({ outcome: 'succeeded' });
    expect(simA.status).toBe(200);
    expect(simA.body.webhook.outcome).toBe('LATE_PAYMENT_OUT_OF_STOCK');
    expect(simA.body.order.status).toBe('EXPIRED');
    expect(simA.body.payment.status).toBe('SUCCEEDED');
    expect(simA.body.tickets).toHaveLength(0);

    const refunds = await ctx.prisma.refund.findMany({
      where: { paymentId: orderA.paymentId },
    });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].reason).toBe('LATE_PAYMENT_OUT_OF_STOCK');
    expect(refunds[0].status).toBe('SUCCEEDED');
    expect(refunds[0].amount).toBe(orderA.totalAmount);
    expect(refunds[0].currency).toBe('XOF');
    expect(refunds[0].providerRefundId).toMatch(/^fake-refund-/);

    // Replay the exact same late webhook -> no second refund, no gateway double-refund.
    const refundSpy = jest.spyOn(ctx.fakeGateway, 'refund');
    const txDetails = await ctx.fakeGateway.getTransaction(orderA.txId);
    const replayRes = await request(ctx.server)
      .post('/api/v1/webhooks/bictorys')
      .set('x-secret-key', process.env.BICTORY_WEBHOOK_SECRET!)
      .send({
        id: orderA.txId,
        type: 'payment',
        status: 'succeeded',
        amount: txDetails.amount + txDetails.merchantFees,
        currency: 'XOF',
        merchantReference: orderA.paymentId,
      });
    expect(replayRes.status).toBe(200);
    expect(await ctx.prisma.refund.count()).toBe(1);
    expect(refundSpy).not.toHaveBeenCalled();
    refundSpy.mockRestore();

    await ctx.outboxWorker.drain();

    // Stock integrity & only B has tickets.
    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(1);
    expect(tt.quantityReserved).toBe(0);

    const tickets = await ctx.prisma.ticket.findMany({
      include: { orderItem: true },
    });
    const orderBRow = await ctx.prisma.order.findUniqueOrThrow({
      where: { id: (await ctx.prisma.payment.findUniqueOrThrow({ where: { id: orderB.paymentId } })).orderId },
    });
    for (const t of tickets) {
      expect(t.orderItem.orderId).toBe(orderBRow.id);
    }
    expect(tickets.length).toBe(1);
  }, 60_000);

  it('paiement tardif alors que le stock restant est réservé par une commande active B -> ne vole pas la réservation de B et rembourse A', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 1 });

    const orderA = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'a-res@example.sn',
    });
    await ctx.expireOrderUseCase.execute(new Date(Date.now() + 60 * 60_000));

    // B reserves (not yet paid) the only remaining unit.
    const resB = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'b-res@example.sn',
    });
    expect(resB.status).toBe(201);

    const simA = await request(ctx.server)
      .post(`/api/v1/dev/payments/${orderA.paymentId}/simulate`)
      .send({ outcome: 'succeeded' });
    expect(simA.status).toBe(200);
    expect(simA.body.webhook.outcome).toBe('LATE_PAYMENT_OUT_OF_STOCK');
    expect(simA.body.order.status).toBe('EXPIRED');

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(0);
    expect(tt.quantityReserved).toBe(1);

    // B can still pay and receive its ticket.
    const paymentB = resB.body.payments[0].id as string;
    const simB = await request(ctx.server)
      .post(`/api/v1/dev/payments/${paymentB}/simulate`)
      .send({ outcome: 'succeeded' });
    expect(simB.body.order.status).toBe('PAID');
    expect(simB.body.tickets).toHaveLength(1);
  }, 60_000);
});
