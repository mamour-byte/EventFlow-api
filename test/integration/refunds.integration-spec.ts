import request from 'supertest';
import {
  EventStatus,
  PromoDiscountType,
  TicketStatus,
} from '../../src/generated/prisma/client.js';
import { PaymentProviderException } from '../../src/infrastructure/payment/payment-gateway.port';
import { REFUND_SUCCEEDED_EVENT } from '../../src/shared/events/outbox-event-types';
import { PaymentsReconciliationService } from '../../src/modules/payments/payments-reconciliation.service';
import type { EventFixture, TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  postOrder,
  resetDatabase,
} from './helpers';
import { TEST_WEBHOOK_SECRET } from './test-env.util';

async function captureError(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (err) {
    return err as Record<string, unknown>;
  }
  throw new Error('La promesse devait être rejetée');
}

describe('Moteur de remboursements (concurrence, idempotence, PSP, webhooks, stock)', () => {
  let ctx: TestAppContext;

  beforeAll(async () => {
    ctx = await bootstrapTestApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ctx.fakeGateway.setRefundOutcome('succeeded');
    jest.restoreAllMocks();
  });

  async function payOrder(
    fixture: EventFixture,
    quantity: number,
    options: { buyerEmail?: string; promoCode?: string } = {},
  ) {
    const created = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity,
      buyerEmail: options.buyerEmail,
      promoCode: options.promoCode,
    });
    const sim = await request(ctx.server)
      .post(`/api/v1/dev/payments/${created.paymentId}/simulate`)
      .send({});
    expect(sim.status).toBe(200);
    expect(sim.body.order.status).toBe('PAID');
    const orderRow = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: created.reference },
    });
    const tickets = await ctx.prisma.ticket.findMany({
      where: { orderItem: { orderId: orderRow.id } },
      orderBy: { id: 'asc' },
    });
    expect(tickets).toHaveLength(quantity);
    return { ...created, orderRow, tickets };
  }

  function postWebhook(body: Record<string, unknown>) {
    return request(ctx.server)
      .post('/api/v1/webhooks/bictorys')
      .set('x-secret-key', TEST_WEBHOOK_SECRET)
      .send(body);
  }

  it('lots chevauchants/disjoints en parallèle sur 5 billets -> jamais de double remboursement, puis solde complet REFUNDED exact', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 20 });
    const paid = await payOrder(fixture, 5);
    const [t0, t1, t2, t3, t4] = paid.tickets.map((t) => t.id);
    const orderId = paid.orderRow.id;

    const batches = [
      { ids: [t0, t1], key: 'batch-A' },
      { ids: [t1, t2], key: 'batch-B' }, // chevauche A sur t1
      { ids: [t3], key: 'batch-C' },
      { ids: [t0, t4], key: 'batch-D' }, // chevauche A sur t0
    ];

    const settled = await Promise.allSettled(
      batches.map((b) =>
        ctx.paymentsService.requestRefund({
          orderId,
          ticketIds: b.ids,
          reason: 'Annulation partielle client',
          idempotencyKey: b.key,
        }),
      ),
    );

    for (const s of settled) {
      if (s.status === 'fulfilled') {
        expect(s.value.status).toBe('SUCCEEDED');
      } else {
        // Les chevauchements perdent proprement sous le verrou Order FOR UPDATE.
        expect(s.reason).toMatchObject({ code: 'TICKET_NOT_REFUNDABLE' });
      }
    }

    // Invariant absolu : au plus 5 RefundTicket actifs, un seul par billet, cohérence Ticket <-> RefundTicket.
    const activeLinks = await ctx.prisma.refundTicket.findMany({
      where: { releasedAt: null },
    });
    expect(activeLinks.length).toBeGreaterThanOrEqual(3);
    expect(activeLinks.length).toBeLessThanOrEqual(5);
    expect(new Set(activeLinks.map((l) => l.ticketId)).size).toBe(activeLinks.length);

    const midTickets = await ctx.prisma.ticket.findMany({
      where: { orderItem: { orderId } },
    });
    const linkedIds = new Set(activeLinks.map((l) => l.ticketId));
    for (const t of midTickets) {
      expect(t.status).toBe(linkedIds.has(t.id) ? 'REFUNDED' : 'ACTIVE');
    }

    const midOrder = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const midPayment = await ctx.prisma.payment.findFirstOrThrow({ where: { orderId } });
    if (activeLinks.length < 5) {
      expect(midOrder.status).toBe('PARTIALLY_REFUNDED');
      expect(midPayment.status).toBe('PARTIALLY_REFUNDED');
    }

    // Rembourser le solde des billets encore ACTIVE (quel que soit l'entrelacement).
    const remainingIds = midTickets
      .filter((t) => t.status === TicketStatus.ACTIVE)
      .map((t) => t.id);
    if (remainingIds.length > 0) {
      const tail = await ctx.paymentsService.requestRefund({
        orderId,
        ticketIds: remainingIds,
        reason: 'Solde restant à rembourser',
        idempotencyKey: 'batch-remaining-tail',
      });
      expect(tail.status).toBe('SUCCEEDED');
    }

    const finalOrder = await ctx.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const finalPayment = await ctx.prisma.payment.findFirstOrThrow({ where: { orderId } });
    expect(finalOrder.status).toBe('REFUNDED');
    expect(finalPayment.status).toBe('REFUNDED');

    const succeededAgg = await ctx.prisma.refund.aggregate({
      where: { orderId, status: 'SUCCEEDED' },
      _sum: { amount: true },
    });
    expect(succeededAgg._sum.amount).toBe(50_000); // == totalAmount à l'unité XOF

    const finalTickets = await ctx.prisma.ticket.findMany({
      where: { orderItem: { orderId } },
    });
    expect(finalTickets.every((t) => t.status === 'REFUNDED')).toBe(true);
    expect(finalTickets).toHaveLength(5);

    // Stock intégralement remis en vente (événement dans le futur) -> quantitySold = 0, statut ACTIVE.
    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(0);
    expect(tt.quantityReserved).toBe(0);
    expect(tt.status).toBe('ACTIVE');

    // Un AuditLog et un événement Outbox par Refund SUCCEEDED (ni plus ni moins).
    const succeededCount = await ctx.prisma.refund.count({
      where: { orderId, status: 'SUCCEEDED' },
    });
    expect(
      await ctx.prisma.auditLog.count({ where: { action: 'REFUND_SUCCEEDED', entityType: 'Refund' } }),
    ).toBe(succeededCount);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: REFUND_SUCCEEDED_EVENT } }),
    ).toBe(succeededCount);
  }, 60_000);

  it('allocation exacte avec remise non divisible : PARTIALLY_REFUNDED puis REFUNDED, somme == totalAmount au XOF près', async () => {
    const fixture = await createEventFixture(ctx.prisma, {
      standardStock: 10,
      standardPrice: 10_000,
    });
    await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'REM2500',
        discountType: PromoDiscountType.FIXED_AMOUNT,
        discountValue: 2_500,
      },
    });
    const paid = await payOrder(fixture, 3, { promoCode: 'REM2500' });
    expect(paid.orderRow.totalAmount).toBe(27_500);
    expect(paid.orderRow.discountAmount).toBe(2_500);
    const [t0, t1, t2] = paid.tickets.map((t) => t.id);

    const r1 = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Remboursement partiel 1',
      idempotencyKey: 'partial-1',
    });
    expect(r1.status).toBe('SUCCEEDED');

    let orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    let payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('PARTIALLY_REFUNDED');
    expect(payDb.status).toBe('PARTIALLY_REFUNDED');
    let tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixture.standardTicketTypeId } });
    expect(tt.quantitySold).toBe(2); // 1 billet remboursé et remis en stock

    // Rembourser un ticket DÉJÀ remboursé échoue proprement.
    const dup = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: paid.orderRow.id,
        ticketIds: [t0],
        reason: 'Doublon interdit',
        idempotencyKey: 'partial-dup',
      }),
    );
    expect(dup.code).toBe('TICKET_NOT_REFUNDABLE');

    const r2 = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t2, t1], // ordre volontairement mélangé
      reason: 'Remboursement solde',
      idempotencyKey: 'partial-2',
    });
    expect(r2.status).toBe('SUCCEEDED');
    expect(r1.amount + r2.amount).toBe(27_500);

    orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('REFUNDED');
    expect(payDb.status).toBe('REFUNDED');
    tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixture.standardTicketTypeId } });
    expect(tt.quantitySold).toBe(0);

    // Payment déjà REFUNDED : refusé par la garde Payment (PAYMENT_NOT_REFUNDABLE).
    const extra = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: paid.orderRow.id,
        ticketIds: [t0],
        reason: 'Trop',
        idempotencyKey: 'partial-3',
      }),
    );
    expect(extra.code).toBe('PAYMENT_NOT_REFUNDABLE');
  }, 60_000);

  it('même idempotencyKey en parallèle (x8) et en séquentiel -> 1 seul Refund, 1 Outbox, 1 AuditLog', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 2);
    const t0 = paid.tickets[0].id;

    const refunds = await Promise.all(
      Array.from({ length: 8 }, () =>
        ctx.paymentsService.requestRefund({
          orderId: paid.orderRow.id,
          ticketIds: [t0],
          reason: 'Motif identique',
          idempotencyKey: 'shared-refund-key-123',
        }),
      ),
    );
    const ids = new Set(refunds.map((r) => r.id));
    expect(ids.size).toBe(1);
    for (const r of refunds) {
      expect(r.status).toBe('SUCCEEDED');
      expect(r.idempotencyKey).not.toBe('shared-refund-key-123'); // clé hachée, jamais en clair
      expect(r.idempotencyKey.length).toBeLessThanOrEqual(180);
    }

    const replay = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Motif identique',
      idempotencyKey: 'shared-refund-key-123',
    });
    expect(replay.id).toBe(refunds[0].id);

    expect(await ctx.prisma.refund.count()).toBe(1);
    expect(await ctx.prisma.refundTicket.count()).toBe(1);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: REFUND_SUCCEEDED_EVENT } }),
    ).toBe(1);
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'REFUND_SUCCEEDED', entityId: refunds[0].id },
      }),
    ).toBe(1);
  }, 60_000);

  it('non-rétrogradation : webhook succeeded tardif ne rétrograde ni Order ni Payment PARTIALLY_REFUNDED', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 3);

    const r = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [paid.tickets[0].id],
      reason: 'Un billet remboursé',
      idempotencyKey: 'partial-nonreg',
    });
    expect(r.status).toBe('SUCCEEDED');

    ctx.fakeGateway.simulateOutcome(paid.txId, 'succeeded');
    for (const type of ['transaction', 'payment.succeeded', 'retry']) {
      const hook = await postWebhook({
        id: paid.txId,
        type,
        status: 'succeeded',
        amount: paid.totalAmount,
        currency: 'XOF',
        merchantReference: paid.paymentId,
      });
      expect(hook.status).toBe(200);
    }

    const orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    const payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('PARTIALLY_REFUNDED');
    expect(payDb.status).toBe('PARTIALLY_REFUNDED');
    expect(await ctx.prisma.refund.count()).toBe(1);
    expect(await ctx.prisma.ticket.count({ where: { status: 'REFUNDED' } })).toBe(1);

    // reconcilePayment sur un paiement PARTIALLY_REFUNDED est un no-op protégé.
    expect(await ctx.paymentsService.reconcilePayment(paid.paymentId)).toBe(false);
  }, 60_000);

  it('webhook refunded rejoué 10x (parallèle à externalEventId distincts + séquentiel) -> exactement 1 seul effet', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 2);

    // L'API de vérification serveur renvoie status='refunded'.
    ctx.fakeGateway.simulateOutcome(paid.txId, 'refunded');

    const parallelHooks = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postWebhook({
          id: paid.txId,
          type: `refund-notification-${i}`, // externalEventId distinct -> force processWebhookEvent
          status: 'refunded',
          amount: paid.totalAmount,
          currency: 'XOF',
          merchantReference: paid.paymentId,
        }),
      ),
    );
    for (const h of parallelHooks) expect(h.status).toBe(200);

    for (let i = 0; i < 5; i++) {
      const h = await postWebhook({
        id: paid.txId,
        status: 'refunded',
        amount: paid.totalAmount,
        currency: 'XOF',
        merchantReference: paid.paymentId,
      });
      expect(h.status).toBe(200);
    }

    await ctx.outboxWorker.drain(50);

    expect(await ctx.prisma.refund.count()).toBe(1);
    const refund = await ctx.prisma.refund.findFirstOrThrow();
    expect(refund.idempotencyKey.startsWith('psp-refund:')).toBe(true);
    expect(refund.status).toBe('SUCCEEDED');
    expect(refund.amount).toBe(paid.totalAmount);
    expect(await ctx.prisma.refundTicket.count()).toBe(2);

    const orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    const payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('REFUNDED');
    expect(payDb.status).toBe('REFUNDED');
    expect(await ctx.prisma.ticket.count({ where: { status: 'REFUNDED' } })).toBe(2);

    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: REFUND_SUCCEEDED_EVENT } }),
    ).toBe(1);
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'REFUND_SUCCEEDED', entityId: refund.id },
      }),
    ).toBe(1);

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixture.standardTicketTypeId } });
    expect(tt.quantitySold).toBe(0);
  }, 60_000);

  it('remboursement manuel PSP (dashboard Bictorys) partiel puis complémentaire : réconciliation par delta, zéro doublon au replay', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 3);

    // 1) Remboursement manuel partiel de 10 000 sur les 30 000.
    ctx.fakeGateway.simulateManualRefund(paid.txId, 10_000);
    const h1 = await postWebhook({
      id: paid.txId,
      type: 'manual-partial',
      status: 'reversed',
      amount: paid.totalAmount,
      currency: 'XOF',
      merchantReference: paid.paymentId,
    });
    expect(h1.status).toBe(200);

    let orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    let payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('PARTIALLY_REFUNDED');
    expect(payDb.status).toBe('PARTIALLY_REFUNDED');
    expect(await ctx.prisma.ticket.count({ where: { status: 'REFUNDED' } })).toBe(1);
    expect(await ctx.prisma.ticket.count({ where: { status: 'ACTIVE' } })).toBe(2);
    expect(await ctx.prisma.refund.count()).toBe(1);

    // 2) Nouveau signal `succeeded` (même état PSP) : pas de second remboursement.
    ctx.fakeGateway.simulateOutcome(paid.txId, 'succeeded');
    const hReplay = await postWebhook({
      id: paid.txId,
      type: 'manual-partial-replay',
      status: 'succeeded',
      amount: paid.totalAmount,
      currency: 'XOF',
      merchantReference: paid.paymentId,
    });
    expect(hReplay.status).toBe(200);
    expect(await ctx.prisma.refund.count()).toBe(1);
    expect(await ctx.prisma.ticket.count({ where: { status: 'REFUNDED' } })).toBe(1);

    // 3) Complément manuel jusqu'au remboursement intégral (20 000 supplémentaires -> cumul 30 000).
    ctx.fakeGateway.simulateManualRefund(paid.txId, 30_000);
    const h2 = await postWebhook({
      id: paid.txId,
      type: 'manual-full',
      status: 'refunded',
      amount: paid.totalAmount,
      currency: 'XOF',
      merchantReference: paid.paymentId,
    });
    expect(h2.status).toBe(200);

    orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    payDb = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
    expect(orderDb.status).toBe('REFUNDED');
    expect(payDb.status).toBe('REFUNDED');
    expect(await ctx.prisma.ticket.count({ where: { status: 'REFUNDED' } })).toBe(3);
    expect(await ctx.prisma.refund.count({ where: { status: 'SUCCEEDED' } })).toBe(2);
    expect(
      (await ctx.prisma.refund.aggregate({ where: { status: 'SUCCEEDED' }, _sum: { amount: true } }))._sum.amount,
    ).toBe(30_000);
    expect(
      await ctx.prisma.auditLog.count({ where: { action: 'REFUND_SUCCEEDED' } }),
    ).toBe(2);
  }, 60_000);

  it('remboursement PENDING -> reste ouvert sans invalider le billet -> réconciliation (reconcileRefund + reconcileNow) -> SUCCEEDED', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 2);
    const [t0, t1] = paid.tickets.map((t) => t.id);

    ctx.fakeGateway.setRefundOutcome('pending');
    const pendingRefund = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Remboursement asynchrone PSP',
      idempotencyKey: 'async-refund-1',
    });
    expect(pendingRefund.status).toBe('PENDING');
    expect(pendingRefund.providerRefundId).toBeTruthy();

    // Tant que ce n'est pas confirmé par le PSP, le billet reste valide et le stock vendu.
    let t0Db = await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: t0 } });
    expect(t0Db.status).toBe('ACTIVE');
    let orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    expect(orderDb.status).toBe('PAID');
    expect(await ctx.prisma.auditLog.count()).toBe(0);

    // Toujours en attente côté PSP -> reconcileRefund false, pas de transition.
    expect(await ctx.paymentsService.reconcileRefund(pendingRefund.id)).toBe(false);

    // Le PSP termine le remboursement de façon asynchrone.
    ctx.fakeGateway.completeRefund(pendingRefund.idempotencyKey, 'succeeded');
    expect(await ctx.paymentsService.reconcileRefund(pendingRefund.id)).toBe(true);
    // Rejouer la réconciliation est sans effet.
    expect(await ctx.paymentsService.reconcileRefund(pendingRefund.id)).toBe(false);

    t0Db = await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: t0 } });
    expect(t0Db.status).toBe('REFUNDED');
    expect(
      (await ctx.prisma.refund.findUniqueOrThrow({ where: { id: pendingRefund.id } })).status,
    ).toBe('SUCCEEDED');

    // Second remboursement PENDING traité par le cron (PaymentsReconciliationService.reconcileNow).
    const pending2 = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t1],
      reason: 'Deuxième remboursement asynchrone',
      idempotencyKey: 'async-refund-2',
    });
    expect(pending2.status).toBe('PENDING');
    ctx.fakeGateway.completeRefund(pending2.idempotencyKey, 'succeeded');

    const recon = ctx.app.get(PaymentsReconciliationService);
    const report = await recon.reconcileNow();
    expect(report.refundsChecked).toBeGreaterThanOrEqual(1);

    expect(
      (await ctx.prisma.refund.findUniqueOrThrow({ where: { id: pending2.id } })).status,
    ).toBe('SUCCEEDED');
    orderDb = await ctx.prisma.order.findUniqueOrThrow({ where: { id: paid.orderRow.id } });
    expect(orderDb.status).toBe('REFUNDED');

    // Emails de confirmation de remboursement envoyés sans échec Outbox.
    await ctx.outboxWorker.drain(50);
    expect(await ctx.prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  }, 60_000);

  it('éligibilité : CHECKED_IN refusé sans allowCheckedIn (accepté avec), commande gratuite PAYMENT_NOT_REFUNDABLE, autre commande 404', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paidA = await payOrder(fixture, 2);
    const paidB = await payOrder(fixture, 1);

    const [a0] = paidA.tickets.map((t) => t.id);

    // Billet d'une AUTRE commande -> 404 TICKET_NOT_FOUND.
    const cross = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: paidA.orderRow.id,
        ticketIds: [paidB.tickets[0].id],
        reason: 'Billet non appartenant à la commande',
        idempotencyKey: 'cross-order-ticket',
      }),
    );
    expect(typeof cross.getStatus).toBe('function');
    expect((cross.getStatus as () => number).call(cross)).toBe(404);
    expect((cross.getResponse as () => Record<string, unknown>).call(cross)).toMatchObject({
      code: 'TICKET_NOT_FOUND',
    });

    // Billet CHECKED_IN : refus par défaut.
    await ctx.prisma.ticket.update({
      where: { id: a0 },
      data: { status: TicketStatus.CHECKED_IN, checkedInAt: new Date() },
    });
    const checkedInRefused = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: paidA.orderRow.id,
        ticketIds: [a0],
        reason: 'Déjà scanné',
        idempotencyKey: 'checked-in-no',
      }),
    );
    expect(checkedInRefused.code).toBe('TICKET_NOT_REFUNDABLE');
    expect(checkedInRefused.status).toBe(409);

    // Exception admin explicite allowCheckedIn: true -> accepté.
    const adminRefund = await ctx.paymentsService.requestRefund({
      orderId: paidA.orderRow.id,
      ticketIds: [a0],
      reason: 'Geste commercial admin après scan',
      idempotencyKey: 'checked-in-yes',
      allowCheckedIn: true,
    });
    expect(adminRefund.status).toBe('SUCCEEDED');
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: a0 } })).status).toBe('REFUNDED');

    // Commande gratuite -> PAYMENT_NOT_REFUNDABLE.
    await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'FREE100',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 100,
      },
    });
    const freeRes = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      promoCode: 'FREE100',
    });
    expect(freeRes.status).toBe(201);
    expect(freeRes.body.status).toBe('PAID');
    expect(freeRes.body.totalAmount).toBe(0);
    const freeOrder = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: freeRes.body.reference as string },
    });
    const freeTicket = await ctx.prisma.ticket.findFirstOrThrow({
      where: { orderItem: { orderId: freeOrder.id } },
    });
    const freeRefundErr = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: freeOrder.id,
        ticketIds: [freeTicket.id],
        reason: 'Tentative remboursement gratuit',
        idempotencyKey: 'refund-free-order',
      }),
    );
    expect(freeRefundErr.code).toBe('PAYMENT_NOT_REFUNDABLE');
  }, 60_000);

  it('politique de remise en stock : pas de restock si événement terminé, CANCELLED, ou restock=false', async () => {
    // A) restock: false explicite
    const fixtureA = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paidA = await payOrder(fixtureA, 2);
    await ctx.paymentsService.requestRefund({
      orderId: paidA.orderRow.id,
      ticketIds: [paidA.tickets[0].id],
      reason: 'Remboursement sans remise en vente',
      idempotencyKey: 'no-restock-flag',
      restock: false,
    });
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: paidA.tickets[0].id } })).status).toBe('REFUNDED');
    expect(
      (await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixtureA.standardTicketTypeId } })).quantitySold,
    ).toBe(2);

    // B) événement CANCELLED
    const fixtureB = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paidB = await payOrder(fixtureB, 2);
    await ctx.prisma.event.update({
      where: { id: fixtureB.eventId },
      data: { status: EventStatus.CANCELLED },
    });
    await ctx.paymentsService.requestRefund({
      orderId: paidB.orderRow.id,
      ticketIds: [paidB.tickets[0].id],
      reason: 'Événement annulé',
      idempotencyKey: 'no-restock-event-cancelled',
    });
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: paidB.tickets[0].id } })).status).toBe('REFUNDED');
    expect(
      (await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixtureB.standardTicketTypeId } })).quantitySold,
    ).toBe(2);

    // C) événement terminé (endsAt <= now)
    const fixtureC = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paidC = await payOrder(fixtureC, 2);
    const now = Date.now();
    await ctx.prisma.$executeRaw`
      UPDATE "Event"
      SET "startsAt" = ${new Date(now - 3 * 3600_000)}, "endsAt" = ${new Date(now - 3600_000)}
      WHERE "id" = ${fixtureC.eventId}::uuid
    `;
    await ctx.paymentsService.requestRefund({
      orderId: paidC.orderRow.id,
      ticketIds: [paidC.tickets[0].id],
      reason: 'Événement déjà terminé',
      idempotencyKey: 'no-restock-event-ended',
    });
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: paidC.tickets[0].id } })).status).toBe('REFUNDED');
    expect(
      (await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: fixtureC.standardTicketTypeId } })).quantitySold,
    ).toBe(2);
  }, 60_000);

  it('erreur PSP non retryable -> Refund FAILED + RefundTicket libéré -> billet re-remboursable ensuite', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 1);
    const t0 = paid.tickets[0].id;

    jest.spyOn(ctx.fakeGateway, 'refund').mockRejectedValueOnce(
      new PaymentProviderException('Rejet définitif PSP (code 403)', { isRetryable: false }),
    );

    const failed = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Première tentative échouée',
      idempotencyKey: 'will-fail-nonretryable',
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.failureMessage).toContain('Rejet définitif');

    const links = await ctx.prisma.refundTicket.findMany({ where: { refundId: failed.id } });
    expect(links).toHaveLength(1);
    expect(links[0].releasedAt).not.toBeNull(); // lien libéré !
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: t0 } })).status).toBe('ACTIVE');
    expect(await ctx.prisma.auditLog.count()).toBe(0);

    // Le billet peut être remboursé une nouvelle fois (FAILED ne consomme pas le budget ni le billet).
    const retrySuccess = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Nouvelle tentative valide',
      idempotencyKey: 'retry-after-failure',
    });
    expect(retrySuccess.status).toBe('SUCCEEDED');
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: t0 } })).status).toBe('REFUNDED');
    expect(await ctx.prisma.refund.count()).toBe(2);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'REFUND_SUCCEEDED' } })).toBe(1);
  }, 60_000);

  it('erreur PSP retryable (timeout réseau) -> Refund reste INITIATED avec liens actifs -> réconciliation ultérieure', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paid = await payOrder(fixture, 1);
    const t0 = paid.tickets[0].id;

    jest.spyOn(ctx.fakeGateway, 'refund').mockRejectedValueOnce(
      new PaymentProviderException('Timeout réseau vers PSP', { isRetryable: true }),
    );

    const refund = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [t0],
      reason: 'Timeout réseau simulé',
      idempotencyKey: 'retryable-timeout-key',
    });
    expect(refund.status).toBe('INITIATED');

    // Liens toujours actifs (le billet ne peut pas être remboursé une 2e fois à l'aveugle).
    const links = await ctx.prisma.refundTicket.findMany({ where: { refundId: refund.id } });
    expect(links).toHaveLength(1);
    expect(links[0].releasedAt).toBeNull();
    const secondAttempt = await captureError(
      ctx.paymentsService.requestRefund({
        orderId: paid.orderRow.id,
        ticketIds: [t0],
        reason: 'Ne pas doubler',
        idempotencyKey: 'blind-second-attempt',
      }),
    );
    // Le Refund INITIATED consomme tout le budget de la commande (1 seul billet) :
    // la garde budget (avant les billets) renvoie REFUND_AMOUNT_EXHAUSTED.
    expect(['REFUND_AMOUNT_EXHAUSTED', 'TICKET_NOT_REFUNDABLE']).toContain(
      secondAttempt.code,
    );
    expect(await ctx.prisma.refund.count()).toBe(1);

    // 1re réconciliation : PSP ne connaît pas encore la clé -> INITIATED passe à PENDING (false).
    expect(await ctx.paymentsService.reconcileRefund(refund.id)).toBe(false);
    expect(
      (await ctx.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status,
    ).toBe('PENDING');

    // Le PSP finit par enregistrer la clé d'idempotence avec succès.
    await ctx.fakeGateway.refund({
      paymentId: paid.paymentId,
      providerTransactionId: paid.txId,
      amount: refund.amount,
      currency: refund.currency,
      reason: refund.reason,
      idempotencyKey: refund.idempotencyKey,
    });
    expect(await ctx.paymentsService.reconcileRefund(refund.id)).toBe(true);
    expect(
      (await ctx.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status,
    ).toBe('SUCCEEDED');
    expect((await ctx.prisma.ticket.findUniqueOrThrow({ where: { id: t0 } })).status).toBe('REFUNDED');
    expect(await ctx.prisma.auditLog.count({ where: { action: 'REFUND_SUCCEEDED' } })).toBe(1);
  }, 60_000);
});
