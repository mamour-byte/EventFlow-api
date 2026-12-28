import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import { PromoDiscountType } from '../../src/generated/prisma/client.js';
import { ORDER_PAID_EVENT } from '../../src/shared/events/outbox-event-types';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  postOrder,
  resetDatabase,
} from './helpers';

describe('Commande gratuite (totalAmount = 0 XOF) sans appel PSP', () => {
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

  it('20 créations parallèles même clé + promo 100% -> 1 commande PAID, billets émis dans la 201, Payment SUCCEEDED 0, aucun createCharge', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 50 });
    const promo = await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'GRATUIT100',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 100,
        maxRedemptions: 100,
      },
    });

    const createChargeSpy = jest.spyOn(ctx.fakeGateway, 'createCharge');

    const email = 'free.awa@example.sn';
    const idempotencyKey = 'free-burst-shared-key';
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        postOrder(ctx.server, {
          eventId: fixture.eventId,
          ticketTypeId: fixture.standardTicketTypeId,
          quantity: 2,
          method: 'ORANGE_MONEY',
          buyerEmail: email,
          promoCode: 'GRATUIT100',
          idempotencyKey,
        }),
      ),
    );

    for (const r of results) {
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('PAID');
      expect(r.body.totalAmount).toBe(0);
      expect(r.body.subtotalAmount).toBe(20_000);
      expect(r.body.discountAmount).toBe(20_000);
      expect(r.body.commissionAmount).toBe(0);
      expect(r.body.paidAt).not.toBeNull();
      expect(r.body.tickets).toHaveLength(2);
      expect(r.body.accessToken).toBeTruthy();
    }

    const references = new Set(results.map((r) => r.body.reference as string));
    expect(references.size).toBe(1);
    const reference = [...references][0];
    const tokens = new Set(results.map((r) => r.body.accessToken as string));
    expect(tokens.size).toBe(1);

    // Aucun appel PSP de création de charge (ni checkoutUrl).
    expect(createChargeSpy).not.toHaveBeenCalled();

    const orders = await ctx.prisma.order.findMany();
    expect(orders).toHaveLength(1);
    const orderId = orders[0].id;
    expect(orders[0].status).toBe('PAID');
    expect(orders[0].totalAmount).toBe(0);

    // Un seul Payment SUCCEEDED de 0 XOF, méthode demandée conservée, idempotencyKey déterministe.
    const payments = await ctx.prisma.payment.findMany({
      where: { orderId },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe('SUCCEEDED');
    expect(payments[0].amount).toBe(0);
    expect(payments[0].currency).toBe('XOF');
    expect(payments[0].method).toBe('ORANGE_MONEY');
    expect(payments[0].providerTransactionId).toBeNull();
    expect(payments[0].idempotencyKey).toBe(`zero:${orderId}`);
    expect(payments[0].paidAt).not.toBeNull();

    // Stock confirmé (vendu, plus réservé), quota promo consommé une seule fois (jamais libéré à PAID).
    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(2);
    expect(tt.quantityReserved).toBe(0);
    expect(
      (await ctx.prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } }))
        .redemptionsCount,
    ).toBe(1);

    // Billets actifs avec PDF + QR PNG sur disque.
    const tickets = await ctx.prisma.ticket.findMany();
    expect(tickets).toHaveLength(2);
    for (const t of tickets) {
      expect(t.status).toBe('ACTIVE');
      expect(t.qrTokenHash).toHaveLength(64); // SHA-256 hex uniquement
      expect(t.pdfStorageKey).toBe(`tickets/${t.publicCode}.pdf`);
      const pdf = await fs.readFile(
        path.join(ctx.storageDir, 'tickets', `${t.publicCode}.pdf`),
      );
      expect(pdf.subarray(0, 4).toString('ascii')).toBe('%PDF');
      await fs.access(
        path.join(ctx.storageDir, 'tickets', `${t.publicCode}.qr.png`),
      );
    }

    // Un seul événement order.paid en Outbox, aucun événement en échec.
    expect(
      await ctx.prisma.outboxEvent.count({
        where: { type: ORDER_PAID_EVENT, aggregateId: orderId },
      }),
    ).toBe(1);
    await ctx.outboxWorker.drain(50);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { status: 'FAILED' } }),
    ).toBe(0);

    // Email billets envoyé une seule fois (avec PJ PDF), aucun email en double après replays.
    const accessToken = results[0].body.accessToken as string;
    const emailsDir = path.join(ctx.storageDir, 'emails');
    const filesBefore = (await fs.readdir(emailsDir)).filter((f) =>
      f.endsWith('.eml'),
    );
    expect(filesBefore).toHaveLength(1);
    const eml = await fs.readFile(path.join(emailsDir, filesBefore[0]), 'utf8');
    expect(eml).toContain(`To: ${email}`);
    expect(eml).toContain('Content-Type: application/pdf;');

    // Replay HTTP post-création : même référence, aucun doublon, quota intact.
    const replay = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      method: 'ORANGE_MONEY',
      buyerEmail: email,
      promoCode: 'GRATUIT100',
      idempotencyKey,
    });
    expect(replay.status).toBe(201);
    expect(replay.body.reference).toBe(reference);
    expect(replay.body.status).toBe('PAID');
    expect(replay.body.tickets).toHaveLength(2);

    // POST /orders/:reference/payments sur commande gratuite déjà payée : rejouable sans erreur.
    const payAgain = await request(ctx.server)
      .post(`/api/v1/orders/${reference}/payments`)
      .set('x-order-access-token', accessToken)
      .send({ method: 'WAVE' });
    expect(payAgain.status).toBe(200);
    expect(payAgain.body.status).toBe('PAID');
    expect(payAgain.body.totalAmount).toBe(0);

    expect(await ctx.prisma.payment.count()).toBe(1);
    expect(await ctx.prisma.ticket.count()).toBe(2);
    expect(
      await ctx.prisma.outboxEvent.count({
        where: { type: ORDER_PAID_EVENT, aggregateId: orderId },
      }),
    ).toBe(1);
    expect(
      (await fs.readdir(emailsDir)).filter((f) => f.endsWith('.eml')),
    ).toHaveLength(1);
    expect(createChargeSpy).not.toHaveBeenCalled();
  }, 60_000);

  it('billet à prix 0 (standardPrice = 0 sans promo) -> commande gratuite confirmée sans PSP', async () => {
    const fixture = await createEventFixture(ctx.prisma, {
      standardStock: 5,
      standardPrice: 0,
    });
    const createChargeSpy = jest.spyOn(ctx.fakeGateway, 'createCharge');

    const res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      method: 'WAVE',
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PAID');
    expect(res.body.totalAmount).toBe(0);
    expect(res.body.tickets).toHaveLength(1);
    expect(createChargeSpy).not.toHaveBeenCalled();

    const payment = await ctx.prisma.payment.findFirstOrThrow();
    expect(payment.status).toBe('SUCCEEDED');
    expect(payment.amount).toBe(0);
    expect(payment.providerTransactionId).toBeNull();
  }, 60_000);
});
