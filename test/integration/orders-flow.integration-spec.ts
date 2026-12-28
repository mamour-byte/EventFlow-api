import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  postOrder,
  resetDatabase,
} from './helpers';

describe('Parcours commandes : idempotence, sécurité token, paiement simulé -> PDF + email, annulation', () => {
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

  it('idempotence HTTP (email normalisé insensible à la casse, replay non double, 5 requêtes parallèles même clé -> 1 seule commande)', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 20 });
    const key = `idem-${Date.now()}`;

    const first = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      buyerEmail: 'Jean.Dupont@Example.SN',
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);
    expect(first.body.buyerEmail).toBe('jean.dupont@example.sn');
    expect(first.body.accessToken).toBeTruthy();
    expect(first.body.reference).toMatch(/^EF-[0-9A-HJKMNP-TV-Z]{10}$/);

    const replay = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      buyerEmail: '  jean.dupont@example.sn ',
      idempotencyKey: key,
    });
    expect(replay.status).toBe(201);
    expect(replay.body.reference).toBe(first.body.reference);
    expect(replay.body.accessToken).toBe(first.body.accessToken);

    // Parallel burst with the same key & case-varied email.
    const parallel = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postOrder(ctx.server, {
          eventId: fixture.eventId,
          ticketTypeId: fixture.standardTicketTypeId,
          quantity: 2,
          buyerEmail:
            i % 2 === 0 ? 'paralleL@Example.sn' : 'PARALLEL@example.sn',
          idempotencyKey: 'parallel-shared-key',
        }),
      ),
    );
    for (const res of parallel) {
      expect(res.status).toBe(201);
    }
    const refs = new Set(parallel.map((r) => r.body.reference as string));
    const tokens = new Set(parallel.map((r) => r.body.accessToken as string));
    expect(refs.size).toBe(1);
    expect(tokens.size).toBe(1);

    // Only 2 distinct orders total, each reserving qty 2 -> reserved 4.
    expect(await ctx.prisma.order.count()).toBe(2);
    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(4);
    expect(await ctx.prisma.payment.count()).toBe(2);

    // Different key with same email creates a genuinely new order.
    const otherKey = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'jean.dupont@example.sn',
      idempotencyKey: `${key}-different`,
    });
    expect(otherKey.status).toBe(201);
    expect(otherKey.body.reference).not.toBe(first.body.reference);
    expect(await ctx.prisma.order.count()).toBe(3);
  }, 60_000);

  it('accès commande invité protégé par token (absent/invalide -> 401, valide -> 200 sans fuite de hash)', async () => {
    const fixture = await createEventFixture(ctx.prisma);
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
    });

    const missing = await request(ctx.server).get(
      `/api/v1/orders/${order.reference}`,
    );
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe('ORDER_ACCESS_DENIED');

    const wrong = await request(ctx.server)
      .get(`/api/v1/orders/${order.reference}`)
      .set('x-order-access-token', 'wrong-token');
    expect(wrong.status).toBe(401);

    const ok = await request(ctx.server)
      .get(`/api/v1/orders/${order.reference}`)
      .set('x-order-access-token', order.accessToken);
    expect(ok.status).toBe(200);
    expect(ok.body.reference).toBe(order.reference);
    expect(ok.body.status).toBe('PENDING_PAYMENT');
    expect(ok.body.accessToken).toBeUndefined();
    expect(JSON.stringify(ok.body)).not.toContain('accessTokenHash');
    expect(JSON.stringify(ok.body)).not.toContain('qrTokenHash');

    const notFound = await request(ctx.server)
      .get('/api/v1/orders/EF-0000000000')
      .set('x-order-access-token', order.accessToken);
    expect(notFound.status).toBe(404);
  }, 60_000);

  it('bout en bout : simulate paiement -> commande PAID, PDF sur disque, emails .eml (MIME multipart avec PJ PDF base64) et .html, consultation billets', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      buyerName: 'Awa Ndiaye',
      buyerEmail: 'awa.ndiaye@example.sn',
      method: 'WAVE',
    });
    expect(order.totalAmount).toBe(20_000);

    const sim = await request(ctx.server)
      .post(`/api/v1/dev/payments/${order.paymentId}/simulate`)
      .send({});

    expect(sim.status).toBe(200);
    expect(sim.body.order.status).toBe('PAID');
    expect(sim.body.payment.status).toBe('SUCCEEDED');
    expect(sim.body.tickets).toHaveLength(2);

    const ticketsDir = path.resolve(process.cwd(), ctx.storageDir, 'tickets');
    const emailsDir = path.resolve(process.cwd(), ctx.storageDir, 'emails');

    for (const t of sim.body.tickets as Array<{ publicCode: string; pdfStorageKey: string }>) {
      expect(t.pdfStorageKey).toBe(`tickets/${t.publicCode}.pdf`);
      const pdfBuffer = await fs.readFile(
        path.join(ticketsDir, `${t.publicCode}.pdf`),
      );
      expect(pdfBuffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
      expect(pdfBuffer.length).toBeGreaterThan(500);
    }

    const emailFiles = await fs.readdir(emailsDir);
    const emlFiles = emailFiles.filter((f) => f.endsWith('.eml'));
    const htmlFiles = emailFiles.filter((f) => f.endsWith('.html'));
    expect(emlFiles).toHaveLength(1);
    expect(htmlFiles).toHaveLength(1);

    const emlRaw = await fs.readFile(path.join(emailsDir, emlFiles[0]), 'utf8');
    expect(emlRaw).toContain('Content-Type: multipart/mixed;');
    expect(emlRaw).toContain('Content-Type: application/pdf;');
    expect(emlRaw).toContain('To: awa.ndiaye@example.sn');
    const emlUnwrapped = emlRaw.replace(/\r?\n/g, '');

    for (const t of sim.body.tickets as Array<{ publicCode: string }>) {
      const pdfBuffer = await fs.readFile(
        path.join(ticketsDir, `${t.publicCode}.pdf`),
      );
      expect(emlRaw).toContain(`filename="${t.publicCode}.pdf"`);
      expect(emlUnwrapped).toContain(pdfBuffer.toString('base64'));
    }

    const htmlContent = await fs.readFile(
      path.join(emailsDir, htmlFiles[0]),
      'utf8',
    );
    expect(htmlContent).toContain(order.reference);
    expect(htmlContent).toContain('Awa Ndiaye');

    // GET /orders/:reference with access token lists tickets without hashes.
    const view = await request(ctx.server)
      .get(`/api/v1/orders/${order.reference}`)
      .set('x-order-access-token', order.accessToken);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('PAID');
    expect(view.body.paidAt).not.toBeNull();
    expect(view.body.tickets).toHaveLength(2);
    for (const t of view.body.tickets as Array<Record<string, unknown>>) {
      expect(Object.keys(t).sort()).toEqual(
        ['publicCode', 'status', 'ticketName'].sort(),
      );
      expect(t.status).toBe('ACTIVE');
    }
    expect(JSON.stringify(view.body)).not.toContain('qrTokenHash');

    // Public ticket endpoint works without access token and leaks no hash.
    const firstPublicCode = view.body.tickets[0].publicCode as string;
    const ticketInfo = await request(ctx.server).get(
      `/api/v1/tickets/${firstPublicCode}`,
    );
    expect(ticketInfo.status).toBe(200);
    expect(ticketInfo.body.publicCode).toBe(firstPublicCode);
    expect(ticketInfo.body.status).toBe('ACTIVE');
    expect(JSON.stringify(ticketInfo.body)).not.toContain('qrTokenHash');

    // Ticket PDF download requires the secret QR token (401 without / with wrong token).
    const pdfNoToken = await request(ctx.server).get(
      `/api/v1/tickets/${firstPublicCode}/pdf`,
    );
    expect(pdfNoToken.status).toBe(401);
    const pdfBadToken = await request(ctx.server)
      .get(`/api/v1/tickets/${firstPublicCode}/pdf`)
      .query({ token: 'invalid-qr-token' });
    expect(pdfBadToken.status).toBe(401);

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantitySold).toBe(2);
    expect(tt.quantityReserved).toBe(0);

    // Re-simulating success does not duplicate tickets or charge again.
    const simAgain = await request(ctx.server)
      .post(`/api/v1/dev/payments/${order.paymentId}/simulate`)
      .send({ outcome: 'succeeded' });
    expect(simAgain.status).toBe(200);
    expect(await ctx.prisma.ticket.count()).toBe(2);
  }, 60_000);

  it('annulation commande PENDING_PAYMENT avec token -> libère stock, paiement CANCELLED, annulation idempotente ; refusée sur commande PAID (409)', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });

    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 3,
    });

    const noAuth = await request(ctx.server).post(
      `/api/v1/orders/${order.reference}/cancel`,
    );
    expect(noAuth.status).toBe(401);

    const cancel1 = await request(ctx.server)
      .post(`/api/v1/orders/${order.reference}/cancel`)
      .set('x-order-access-token', order.accessToken);
    expect(cancel1.status).toBe(200);
    expect(cancel1.body.status).toBe('CANCELLED');
    expect(cancel1.body.cancelledAt).not.toBeNull();

    const cancel2 = await request(ctx.server)
      .post(`/api/v1/orders/${order.reference}/cancel`)
      .set('x-order-access-token', order.accessToken);
    expect(cancel2.status).toBe(200);
    expect(cancel2.body.status).toBe('CANCELLED');

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(0);
    expect(tt.quantitySold).toBe(0);

    const payments = await ctx.prisma.payment.findMany({
      where: { orderId: (await ctx.prisma.order.findUniqueOrThrow({ where: { reference: order.reference } })).id },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe('CANCELLED');

    await ctx.outboxWorker.drain();
    const failedOutbox = await ctx.prisma.outboxEvent.count({
      where: { status: 'FAILED' },
    });
    expect(failedOutbox).toBe(0);

    // Paid order cannot be cancelled.
    const paid = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
    });
    const simPaid = await request(ctx.server)
      .post(`/api/v1/dev/payments/${paid.paymentId}/simulate`)
      .send({});
    expect(simPaid.body.order.status).toBe('PAID');

    const cancelPaid = await request(ctx.server)
      .post(`/api/v1/orders/${paid.reference}/cancel`)
      .set('x-order-access-token', paid.accessToken);
    expect(cancelPaid.status).toBe(409);
    expect(cancelPaid.body.code).toBe('ORDER_CANNOT_BE_CANCELLED');
  }, 60_000);
});
