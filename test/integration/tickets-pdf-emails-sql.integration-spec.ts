import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Logger } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import request from 'supertest';
import { PromoDiscountType } from '../../src/generated/prisma/client.js';
import { GlobalExceptionFilter } from '../../src/shared/filters/global-exception.filter';
import { sha256 } from '../../src/shared/utils/crypto.util';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  postOrder,
  resetDatabase,
} from './helpers';

function binaryParser(
  res: NodeJS.ReadableStream,
  callback: (err: Error | null, body: Buffer | null) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', (err: Error) => callback(err, null));
}

describe('Emails FR, PDF HTTP sécurisé et mapping erreurs SQL réelles', () => {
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

  async function payAndGetOrder(
    fixture: { eventId: string; standardTicketTypeId: string },
    quantity: number,
    buyerEmail: string,
  ) {
    const created = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity,
      buyerEmail,
    });
    const sim = await request(ctx.server)
      .post(`/api/v1/dev/payments/${created.paymentId}/simulate`)
      .send({});
    expect(sim.status).toBe(200);
    expect(sim.body.order.status).toBe('PAID');
    await ctx.outboxWorker.drain(50);
    const orderRow = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: created.reference },
    });
    const tickets = await ctx.prisma.ticket.findMany({
      where: { orderItem: { orderId: orderRow.id } },
      orderBy: { id: 'asc' },
    });
    return { ...created, orderRow, tickets };
  }

  async function readEmails(): Promise<
    Array<{ base: string; html: string; eml: string }>
  > {
    const dir = path.join(ctx.storageDir, 'emails');
    await fs.mkdir(dir, { recursive: true });
    const files = await fs.readdir(dir);
    const htmlFiles = files.filter((f) => f.endsWith('.html')).sort();
    const out: Array<{ base: string; html: string; eml: string }> = [];
    for (const f of htmlFiles) {
      const base = f.replace(/\.html$/, '');
      const html = await fs.readFile(path.join(dir, f), 'utf8');
      const eml = await fs.readFile(path.join(dir, `${base}.eml`), 'utf8');
      out.push({ base, html, eml });
    }
    return out;
  }

  it('4 handlers NotificationsService : emails FR annulation, expiration, remboursement, billets (PJ PDF uniquement sur billets), 0 Outbox FAILED', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 20 });

    // 1) Commande annulée (10 000 XOF).
    const cancelRes = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      buyerEmail: 'awa.cancel@example.sn',
    });
    expect(cancelRes.status).toBe(201);
    const refCancel = cancelRes.body.reference as string;
    const cancelHttp = await request(ctx.server)
      .post(`/api/v1/orders/${refCancel}/cancel`)
      .set('x-order-access-token', cancelRes.body.accessToken as string);
    expect(cancelHttp.status).toBe(200);

    // 2) Commande expirée (2 x 10 000 = 20 000 XOF).
    const expireRes = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      buyerEmail: 'cheikh.expire@example.sn',
    });
    expect(expireRes.status).toBe(201);
    const refExpire = expireRes.body.reference as string;
    const expired = await ctx.expireOrderUseCase.execute(
      new Date(Date.now() + 60 * 60_000),
    );
    expect(expired.expiredCount).toBe(1);

    // 3) Commande payée puis partiellement remboursée (1 billet sur 2 -> 10 000 XOF remboursés).
    const paid = await payAndGetOrder(fixture, 2, 'fatou.refund@example.sn');
    const refund = await ctx.paymentsService.requestRefund({
      orderId: paid.orderRow.id,
      ticketIds: [paid.tickets[0].id],
      reason: 'Empêchement client',
      idempotencyKey: 'email-refund-test-1',
    });
    expect(refund.status).toBe('SUCCEEDED');

    await ctx.outboxWorker.drain(50);

    // Tous les types émis ont un handler enregistré : aucun événement en échec ni en attente.
    expect(await ctx.prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    expect(
      await ctx.prisma.outboxEvent.count({
        where: { status: { in: ['PENDING', 'PROCESSING'] } },
      }),
    ).toBe(0);

    const emails = await readEmails();

    // Email d'annulation
    const cancelMail = emails.find((e) => e.html.includes(refCancel));
    expect(cancelMail).toBeDefined();
    expect(cancelMail!.html).toContain('annulée');
    expect(cancelMail!.html).toContain('10 000 XOF');
    expect(cancelMail!.eml).toContain('To: awa.cancel@example.sn');
    expect(cancelMail!.eml).not.toContain('Content-Type: application/pdf;');

    // Email d'expiration
    const expireMail = emails.find((e) => e.html.includes(refExpire));
    expect(expireMail).toBeDefined();
    expect(expireMail!.html).toContain('expiration');
    expect(expireMail!.html).toContain('20 000 XOF');
    expect(expireMail!.eml).toContain('To: cheikh.expire@example.sn');
    expect(expireMail!.eml).not.toContain('Content-Type: application/pdf;');

    // Email de remboursement (montant du remboursement + total remboursé)
    const refundMail = emails.find(
      (e) => e.html.includes(paid.reference) && e.html.includes('remboursement'),
    );
    expect(refundMail).toBeDefined();
    expect(refundMail!.html).toContain('10 000 XOF');
    expect(refundMail!.html).toContain('Wave, Orange Money ou Free Money');
    expect(refundMail!.eml).toContain('To: fatou.refund@example.sn');
    expect(refundMail!.eml).not.toContain('Content-Type: application/pdf;');

    // Email de billets (le seul avec pièce(s) jointe(s) PDF)
    const ticketsMail = emails.find(
      (e) => e.html.includes(paid.reference) && e.html.includes('Merci pour votre achat'),
    );
    expect(ticketsMail).toBeDefined();
    expect(ticketsMail!.eml).toContain('To: fatou.refund@example.sn');
    expect(ticketsMail!.eml).toContain('Content-Type: application/pdf;');
    for (const t of paid.tickets) {
      expect(ticketsMail!.eml).toContain(`filename="${t.publicCode}.pdf"`);
    }
  }, 60_000);

  it('PDF HTTP : ancienne route ?token= et nouvelle route par commande (401, 404 cross-order, 409 TICKET_NOT_VALID, headers, PNG)', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const paidA = await payAndGetOrder(fixture, 1, 'pdf.a@example.sn');
    const paidB = await payAndGetOrder(fixture, 1, 'pdf.b@example.sn');

    const codeA = paidA.tickets[0].publicCode;
    const codeB = paidB.tickets[0].publicCode;
    const refA = paidA.reference;

    // PNG du QR code persisté à l'émission.
    await fs.access(
      path.join(ctx.storageDir, 'tickets', `${codeA}.qr.png`),
    );

    // --- Ancienne route GET /api/v1/tickets/:publicCode/pdf?token=... ---
    const noToken = await request(ctx.server).get(`/api/v1/tickets/${codeA}/pdf`);
    expect(noToken.status).toBe(401);

    const badToken = await request(ctx.server)
      .get(`/api/v1/tickets/${codeA}/pdf`)
      .query({ token: 'mauvais-token' });
    expect(badToken.status).toBe(401);

    const qrToken = 'secret-qr-token-billet-A-987654321';
    await ctx.prisma.ticket.update({
      where: { id: paidA.tickets[0].id },
      data: { qrTokenHash: sha256(qrToken) },
    });

    const legacyOk = await request(ctx.server)
      .get(`/api/v1/tickets/${codeA}/pdf`)
      .query({ token: qrToken })
      .buffer(true)
      .parse((res, cb) =>
        binaryParser(res as unknown as NodeJS.ReadableStream, cb),
      );
    expect(legacyOk.status).toBe(200);
    expect(legacyOk.headers['content-type']).toContain('application/pdf');
    expect(legacyOk.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.isBuffer(legacyOk.body)).toBe(true);
    const legacyBuf = legacyOk.body as Buffer;
    expect(legacyBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');
    expect(legacyBuf.length).toBeGreaterThan(500);

    // --- Nouvelle route GET /api/v1/orders/:reference/tickets/:publicCode/pdf ---
    const orderPdfUrl = `/api/v1/orders/${refA}/tickets/${codeA}/pdf`;
    const orderNoToken = await request(ctx.server).get(orderPdfUrl);
    expect(orderNoToken.status).toBe(401);

    const orderBadToken = await request(ctx.server)
      .get(orderPdfUrl)
      .set('x-order-access-token', 'mauvais-access-token');
    expect(orderBadToken.status).toBe(401);

    const orderOk = await request(ctx.server)
      .get(orderPdfUrl)
      .set('x-order-access-token', paidA.accessToken)
      .buffer(true)
      .parse((res, cb) =>
        binaryParser(res as unknown as NodeJS.ReadableStream, cb),
      );
    expect(orderOk.status).toBe(200);
    expect(orderOk.headers['content-type']).toContain('application/pdf');
    expect(orderOk.headers['cache-control']).toBe('private, no-store');
    expect((orderOk.body as Buffer).equals(legacyBuf)).toBe(true);

    // Billet de la commande B demandé sous la référence de A -> 404 TICKET_NOT_FOUND.
    const crossOrder = await request(ctx.server)
      .get(`/api/v1/orders/${refA}/tickets/${codeB}/pdf`)
      .set('x-order-access-token', paidA.accessToken);
    expect(crossOrder.status).toBe(404);
    expect(crossOrder.body.code).toBe('TICKET_NOT_FOUND');

    // Remboursement du billet A -> les DEUX routes refusent le PDF avec 409 TICKET_NOT_VALID.
    const refund = await ctx.paymentsService.requestRefund({
      orderId: paidA.orderRow.id,
      ticketIds: [paidA.tickets[0].id],
      reason: 'Remboursement complet du seul billet',
      idempotencyKey: 'pdf-refund-a',
    });
    expect(refund.status).toBe('SUCCEEDED');
    expect(
      (await ctx.prisma.ticket.findUniqueOrThrow({
        where: { id: paidA.tickets[0].id },
      })).status,
    ).toBe('REFUNDED');

    const legacyRefunded = await request(ctx.server)
      .get(`/api/v1/tickets/${codeA}/pdf`)
      .query({ token: qrToken });
    expect(legacyRefunded.status).toBe(409);
    expect(legacyRefunded.body.code).toBe('TICKET_NOT_VALID');

    const orderRefunded = await request(ctx.server)
      .get(orderPdfUrl)
      .set('x-order-access-token', paidA.accessToken);
    expect(orderRefunded.status).toBe(409);
    expect(orderRefunded.body.code).toBe('TICKET_NOT_VALID');
  }, 60_000);

  it('vraies erreurs SQL PostgreSQL (23514, 23502, 23505) levées sur eventflow_test -> GlobalExceptionFilter sans fuite', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const filter = new GlobalExceptionFilter();
    const runFilter = (exception: unknown) => {
      const mockRes = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const host = {
        switchToHttp: () => ({
          getResponse: () => mockRes,
          getRequest: () => ({
            originalUrl: '/api/v1/orders?token=top-secret',
            url: '/api/v1/orders?token=top-secret',
            requestId: 'req-sql-real',
          }),
        }),
      } as unknown as ArgumentsHost;
      filter.catch(exception, host);
      expect(mockRes.status).toHaveBeenCalledTimes(1);
      return {
        status: mockRes.status.mock.calls[0][0] as number,
        body: mockRes.json.mock.calls[0][0] as Record<string, unknown>,
      };
    };

    const fixture = await createEventFixture(ctx.prisma, { standardStock: 5 });
    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
    });
    const orderRow = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });

    // 1) 23514 : violation de CHECK chk_ticket_type_price (price >= 0).
    const rawCheckErr: unknown = await ctx.prisma
      .$executeRaw`UPDATE "TicketType" SET "price" = -1 WHERE "id" = ${fixture.standardTicketTypeId}::uuid`
      .catch((e: unknown) => e);
    expect(rawCheckErr).toBeInstanceOf(Error);
    const checkMapped = runFilter(rawCheckErr);
    expect(checkMapped.status).toBe(409);
    expect(checkMapped.body.code).toBe('BUSINESS_RULE_CONFLICT');
    expect(checkMapped.body.path).toBe('/api/v1/orders');
    expect(JSON.stringify(checkMapped.body)).not.toContain('chk_ticket_type_price');
    expect(JSON.stringify(checkMapped.body)).not.toContain('token=top-secret');

    // 2) 23502 : violation NOT NULL sur "subtotalAmount" -> 400 sans nom de colonne.
    const rawNotNullErr: unknown = await ctx.prisma
      .$executeRaw`UPDATE "Order" SET "subtotalAmount" = NULL WHERE "id" = ${orderRow.id}::uuid`
      .catch((e: unknown) => e);
    expect(rawNotNullErr).toBeInstanceOf(Error);
    const notNullMapped = runFilter(rawNotNullErr);
    expect(notNullMapped.status).toBe(400);
    expect(notNullMapped.body.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(notNullMapped.body)).not.toContain('subtotalAmount');
    expect(JSON.stringify(notNullMapped.body)).not.toContain('"Order"');

    // 3) 23505 : violation d'unicité réelle (PromoCode dupliqué sur le même événement) -> 409 RESOURCE_CONFLICT.
    await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'DUPSQL',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 10,
      },
    });
    const rawUniqueErr: unknown = await ctx.prisma.promoCode
      .create({
        data: {
          eventId: fixture.eventId,
          code: 'DUPSQL',
          discountType: PromoDiscountType.PERCENTAGE,
          discountValue: 20,
        },
      })
      .catch((e: unknown) => e);
    expect(rawUniqueErr).toBeInstanceOf(Error);
    const uniqueMapped = runFilter(rawUniqueErr);
    expect(uniqueMapped.status).toBe(409);
    expect(uniqueMapped.body.code).toBe('RESOURCE_CONFLICT');
  }, 60_000);
});
