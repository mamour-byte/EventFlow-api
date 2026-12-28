import { createHash } from 'node:crypto';
import request from 'supertest';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  resetDatabase,
} from './helpers';
import { TEST_WEBHOOK_SECRET } from './test-env.util';

function webhookPayload(params: {
  txId: string;
  status: string;
  amount: number;
  merchantReference: string;
  type?: string;
}) {
  return {
    id: params.txId,
    type: params.type ?? 'payment',
    status: params.status,
    amount: params.amount,
    currency: 'XOF',
    merchantReference: params.merchantReference,
    paymentReference: `ref_${params.txId}`,
  };
}

function postWebhook(
  ctx: TestAppContext,
  payload: Record<string, unknown>,
  secret?: string | null,
) {
  const effectiveSecret = secret === undefined ? TEST_WEBHOOK_SECRET : secret;
  const req = request(ctx.server)
    .post('/api/v1/webhooks/bictorys')
    .send(payload);
  if (effectiveSecret !== null) {
    req.set('x-secret-key', effectiveSecret);
  }
  return req;
}

describe('Webhooks Bictorys : secret, idempotence, vérification API et émission billets', () => {
  let ctx: TestAppContext;

  beforeAll(async () => {
    ctx = await bootstrapTestApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    jest.restoreAllMocks();
  });

  it('mauvais ou absent X-Secret-Key -> 401 et aucune ligne WebhookEvent persistée', async () => {
    const fixture = await createEventFixture(ctx.prisma);
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });

    const res1 = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
      'wrong-secret-key-0123456789',
    );
    expect(res1.status).toBe(401);
    expect(res1.body.code).toBe('INVALID_WEBHOOK_SECRET');

    const res2 = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
      null,
    );
    expect(res2.status).toBe(401);

    expect(await ctx.prisma.webhookEvent.count()).toBe(0);
    const o = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    expect(o.status).toBe('PENDING_PAYMENT');
  });

  it('10 webhooks succeeded IDENTIQUES en parallèle -> 1 WebhookEvent, 1 Order PAID, stock confirmé 1 fois, billets émis via Outbox sans doublon', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 5 });
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
    });

    ctx.fakeGateway.simulateOutcome(order.txId, 'succeeded');
    const payload = webhookPayload({
      txId: order.txId,
      status: 'succeeded',
      amount: order.totalAmount,
      merchantReference: order.paymentId,
    });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postWebhook(ctx, payload)),
    );

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body.received).toBe(true);
    }

    const events = await ctx.prisma.webhookEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe('PROCESSED');
    expect(events[0].apiVerified).toBe(true);
    expect(events[0].paymentId).toBe(order.paymentId);

    const dbOrder = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    expect(dbOrder.status).toBe('PAID');
    expect(dbOrder.paidAt).not.toBeNull();

    const dbPayment = await ctx.prisma.payment.findUniqueOrThrow({
      where: { id: order.paymentId },
    });
    expect(dbPayment.status).toBe('SUCCEEDED');

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(0);
    expect(tt.quantitySold).toBe(2);

    // Nothing ticket-related happens inside the payment transaction: Outbox only.
    const paidOutbox = await ctx.prisma.outboxEvent.findMany({
      where: { type: 'order.paid' },
    });
    expect(paidOutbox).toHaveLength(1);
    expect(paidOutbox[0].status).toBe('PENDING');
    expect(await ctx.prisma.ticket.count()).toBe(0);

    await ctx.outboxWorker.drain();
    expect(await ctx.prisma.ticket.count()).toBe(2);

    // Replaying drain + duplicate webhook after processing never reissues tickets.
    await ctx.outboxWorker.drain();
    const replay = await postWebhook(ctx, payload);
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);

    expect(await ctx.prisma.ticket.count()).toBe(2);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: 'order.paid' } }),
    ).toBe(1);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: 'tickets.issued' } }),
    ).toBe(1);
    expect(await ctx.prisma.webhookEvent.count()).toBe(1);

    const tickets = await ctx.prisma.ticket.findMany();
    for (const t of tickets) {
      expect(t.qrTokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(t.pdfStorageKey).toBe(`tickets/${t.publicCode}.pdf`);
    }
  }, 60_000);

  it('séquence pending -> succeeded -> failed (confirmé par API puis seulement mensonger dans le payload) ne rétrograde jamais un paiement SUCCEEDED', async () => {
    const fixture = await createEventFixture(ctx.prisma);
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
    });

    // 1. Pending webhook (fake gateway is already 'pending' after createCharge).
    const pendingRes = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'pending',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.outcome).toBe('PAYMENT_PENDING');
    expect(
      (await ctx.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('PENDING');

    // 2. Succeeded webhook after API state becomes succeeded.
    ctx.fakeGateway.simulateOutcome(order.txId, 'succeeded');
    const okRes = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.outcome).toBe('ORDER_PAID');

    await ctx.outboxWorker.drain();
    expect(await ctx.prisma.ticket.count()).toBe(1);

    // 3a. Provider API later reports 'failed' -> Payment SUCCEEDED must not regress.
    ctx.fakeGateway.simulateOutcome(order.txId, 'failed');
    const failedRes = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'failed',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(failedRes.status).toBe(200);
    expect(failedRes.body.outcome).toBe('PAYMENT_FAILED');

    // 3b. Attacker sends forged status 'failed' while provider API still says 'succeeded' -> ignored.
    ctx.fakeGateway.simulateOutcome(order.txId, 'succeeded');
    const forgedRes = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'failed',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(forgedRes.status).toBe(200);

    await ctx.outboxWorker.drain();

    const dbPayment = await ctx.prisma.payment.findUniqueOrThrow({
      where: { id: order.paymentId },
    });
    expect(dbPayment.status).toBe('SUCCEEDED');
    expect(dbPayment.failureMessage).toBeNull();
    expect(
      (await ctx.prisma.order.findUniqueOrThrow({ where: { id: dbPayment.orderId } })).status,
    ).toBe('PAID');
    expect(await ctx.prisma.ticket.count()).toBe(1);
  }, 60_000);

  it('incohérence de montant entre API Bictorys et commande -> paiement non crédité, commande non payée, WebhookEvent FAILED sans retry, aucun billet', async () => {
    const fixture = await createEventFixture(ctx.prisma);
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
    });

    ctx.fakeGateway.simulateOutcome(order.txId, 'succeeded');
    const realGetTransaction =
      ctx.fakeGateway.getTransaction.bind(ctx.fakeGateway);
    const spy = jest
      .spyOn(ctx.fakeGateway, 'getTransaction')
      .mockImplementation(async (txId: string) => {
        const details = await realGetTransaction(txId);
        if (txId !== order.txId) return details;
        return { ...details, amount: 100, merchantFees: 0 };
      });

    const res = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('VERIFICATION_MISMATCH');

    const dbPayment = await ctx.prisma.payment.findUniqueOrThrow({
      where: { id: order.paymentId },
    });
    expect(dbPayment.status).not.toBe('SUCCEEDED');

    const dbOrder = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    expect(dbOrder.status).toBe('PENDING_PAYMENT');

    const event = await ctx.prisma.webhookEvent.findFirstOrThrow();
    expect(event.status).toBe('FAILED');
    expect(event.nextRetryAt).toBeNull();
    expect(event.processingError).toContain('Vérification API');

    await ctx.outboxWorker.drain();
    expect(await ctx.prisma.ticket.count()).toBe(0);

    spy.mockRestore();

    // Also verify merchantReference mismatch is rejected.
    ctx.fakeGateway.simulateOutcome(order.txId, 'succeeded');
    const spy2 = jest
      .spyOn(ctx.fakeGateway, 'getTransaction')
      .mockImplementation(async (txId: string) => {
        const details = await realGetTransaction(txId);
        if (txId !== order.txId) return details;
        return { ...details, merchantReference: '00000000-0000-0000-0000-000000000000' };
      });
    const res2 = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(res2.body.outcome).toBe('VERIFICATION_MISMATCH');
    expect(
      (await ctx.prisma.order.findUniqueOrThrow({ where: { id: dbOrder.id } })).status,
    ).toBe('PENDING_PAYMENT');
    spy2.mockRestore();
  }, 60_000);

  it('stock réservé n\'est jamais vendu à un webhook non vérifié et sha256 du token d\'accès uniquement stocké en base', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 3 });
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 3,
    });

    const dbOrder = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    const expectedHash = createHash('sha256')
      .update(order.accessToken)
      .digest('hex');
    expect(dbOrder.accessTokenHash).toBe(expectedHash);
    expect(JSON.stringify(dbOrder)).not.toContain(order.accessToken);

    // Webhook payload lies about status 'succeeded', but API still has 'pending' -> no credit.
    const res = await postWebhook(
      ctx,
      webhookPayload({
        txId: order.txId,
        status: 'succeeded',
        amount: order.totalAmount,
        merchantReference: order.paymentId,
      }),
    );
    expect(res.status).toBe(200);
    expect(
      (await ctx.prisma.order.findUniqueOrThrow({ where: { id: dbOrder.id } })).status,
    ).toBe('PENDING_PAYMENT');
    expect(
      (await ctx.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('PENDING');
  }, 60_000);
});
