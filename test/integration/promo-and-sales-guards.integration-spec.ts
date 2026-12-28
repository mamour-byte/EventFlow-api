import request from 'supertest';
import {
  PromoDiscountType,
  TicketTypeStatus,
  EventVisibility,
  EventStatus,
} from '../../src/generated/prisma/client.js';
import {
  ORDER_CANCELLED_EVENT,
  ORDER_EXPIRED_EVENT,
} from '../../src/shared/events/outbox-event-types';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  createOrderOk,
  postOrder,
  resetDatabase,
} from './helpers';

describe('Promo (quota atomique), gardes de vente, cycle SOLD_OUT et commission', () => {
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

  it('promo maxRedemptions=10 : 50 créations parallèles -> 10 x 201, 40 x 409 PROMO_CODE_UNAVAILABLE, compteur exact', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 100 });
    const promo = await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'DIXPCT',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 10,
        maxRedemptions: 10,
      },
    });

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        postOrder(ctx.server, {
          eventId: fixture.eventId,
          ticketTypeId: fixture.standardTicketTypeId,
          quantity: 1,
          promoCode: 'dixpct', // teste aussi la normalisation uppercase
        }),
      ),
    );

    const ok = results.filter((r) => r.status === 201);
    const conflict = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(10);
    expect(conflict).toHaveLength(40);
    for (const r of conflict) {
      expect(r.body.code).toBe('PROMO_CODE_UNAVAILABLE');
    }
    for (const r of ok) {
      expect(r.body.discountAmount).toBe(1_000);
      expect(r.body.totalAmount).toBe(9_000);
    }

    const reloaded = await ctx.prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
    });
    expect(reloaded.redemptionsCount).toBe(10);

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(10);

    expect(
      await ctx.prisma.order.count({ where: { promoCodeId: promo.id } }),
    ).toBe(10);
  }, 60_000);

  it('10 annulations parallèles puis expirations concurrentes : quota promo libéré exactement une fois par commande', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 100 });
    const promo = await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'STOCK10',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 10,
        maxRedemptions: 20,
      },
    });

    const orders: Array<Awaited<ReturnType<typeof createOrderOk>>> = [];
    for (let i = 0; i < 6; i++) {
      orders.push(
        await createOrderOk(ctx.server, {
          eventId: fixture.eventId,
          ticketTypeId: fixture.standardTicketTypeId,
          quantity: 2,
          promoCode: 'STOCK10',
          buyerEmail: `promo-${i}@example.sn`,
        }),
      );
    }
    expect(
      (await ctx.prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } }))
        .redemptionsCount,
    ).toBe(6);

    // 10 annulations simultanées sur la même commande.
    const cancels = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(ctx.server)
          .post(`/api/v1/orders/${orders[0].reference}/cancel`)
          .set('x-order-access-token', orders[0].accessToken),
      ),
    );
    for (const c of cancels) {
      expect(c.status).toBe(200);
      expect(c.body.status).toBe('CANCELLED');
    }

    let promoReloaded = await ctx.prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
    });
    expect(promoReloaded.redemptionsCount).toBe(5); // décrémenté d'exactement 1

    // 10 expirations concurrentes (balayeuse appelée en rafale) sur les 5 commandes restantes.
    await Promise.all(
      Array.from({ length: 10 }, () =>
        ctx.expireOrderUseCase.execute(new Date(Date.now() + 60 * 60_000)),
      ),
    );

    promoReloaded = await ctx.prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
    });
    expect(promoReloaded.redemptionsCount).toBe(0); // jamais négatif

    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(0);

    const expiredCount = await ctx.prisma.order.count({
      where: { promoCodeId: promo.id, status: 'EXPIRED' },
    });
    expect(expiredCount).toBe(5);

    // Événements Outbox émis une seule fois par transition effective.
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: ORDER_CANCELLED_EVENT } }),
    ).toBe(1);
    expect(
      await ctx.prisma.outboxEvent.count({ where: { type: ORDER_EXPIRED_EVENT } }),
    ).toBe(5);

    // L'annulation répétée après expiration ne re-libère rien.
    const afterCancelExpired = await request(ctx.server)
      .post(`/api/v1/orders/${orders[1].reference}/cancel`)
      .set('x-order-access-token', orders[1].accessToken);
    expect(afterCancelExpired.status).toBe(409);
    expect(
      (await ctx.prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } }))
        .redemptionsCount,
    ).toBe(0);
  }, 60_000);

  it('commande payée : le quota promo est consommé définitivement (ni annulation ni expiration ne le libèrent)', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const promo = await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'PAIDPROMO',
        discountType: PromoDiscountType.FIXED_AMOUNT,
        discountValue: 2_000,
        maxRedemptions: 5,
      },
    });

    const order = await createOrderOk(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 1,
      promoCode: 'PAIDPROMO',
    });
    expect(order.totalAmount).toBe(8_000);

    const sim = await request(ctx.server)
      .post(`/api/v1/dev/payments/${order.paymentId}/simulate`)
      .send({});
    expect(sim.status).toBe(200);
    expect(sim.body.order.status).toBe('PAID');

    const cancelPaid = await request(ctx.server)
      .post(`/api/v1/orders/${order.reference}/cancel`)
      .set('x-order-access-token', order.accessToken);
    expect(cancelPaid.status).toBe(409);

    await ctx.expireOrderUseCase.execute(new Date(Date.now() + 60 * 60_000));

    const orderDb = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: order.reference },
    });
    expect(orderDb.status).toBe('PAID');
    expect(orderDb.promoCodeId).toBe(promo.id);
    expect(
      (await ctx.prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } }))
        .redemptionsCount,
    ).toBe(1);
  }, 60_000);

  it('gardes de vente : salesStartAt futur, salesEndAt passé, événement terminé, visibilité PRIVATE -> 409 codes précis', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    const now = Date.now();

    await ctx.prisma.ticketType.update({
      where: { id: fixture.standardTicketTypeId },
      data: { salesStartAt: new Date(now + 60 * 60_000) },
    });
    let res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TICKET_SALES_NOT_STARTED');

    await ctx.prisma.ticketType.update({
      where: { id: fixture.standardTicketTypeId },
      data: { salesStartAt: null, salesEndAt: new Date(now - 60_000) },
    });
    res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TICKET_SALES_ENDED');

    await ctx.prisma.ticketType.update({
      where: { id: fixture.standardTicketTypeId },
      data: { salesEndAt: null },
    });
    await ctx.prisma.$executeRaw`
      UPDATE "Event"
      SET "startsAt" = ${new Date(now - 2 * 3600_000)},
          "endsAt" = ${new Date(now - 3600_000)}
      WHERE "id" = ${fixture.eventId}::uuid
    `;
    res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EVENT_ALREADY_ENDED');

    await ctx.prisma.event.update({
      where: { id: fixture.eventId },
      data: {
        startsAt: new Date(now + 7 * 24 * 3600_000),
        endsAt: new Date(now + 8 * 24 * 3600_000),
        visibility: EventVisibility.PRIVATE,
      },
    });
    res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EVENT_NOT_PUBLIC');

    // Rien n'a été réservé par ces tentatives refusées.
    const tt = await ctx.prisma.ticketType.findUniqueOrThrow({
      where: { id: fixture.standardTicketTypeId },
    });
    expect(tt.quantityReserved).toBe(0);
    expect(await ctx.prisma.order.count()).toBe(0);
  }, 60_000);

  it('cycle SOLD_OUT <-> ACTIVE à l’épuisement/libération ; INACTIVE jamais réactivé et refusé en vente', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 2 });
    const ttId = fixture.standardTicketTypeId;

    const first = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: ttId,
      quantity: 2,
    });
    expect(first.status).toBe(201);
    let tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: ttId } });
    expect(tt.status).toBe(TicketTypeStatus.SOLD_OUT);
    expect(tt.quantityReserved).toBe(2);

    // Commande suivante : INSUFFICIENT_STOCK (409), jamais TICKET_TYPE_UNAVAILABLE.
    const overflow = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: ttId,
      quantity: 1,
    });
    expect(overflow.status).toBe(409);
    expect(overflow.body.code).toBe('INSUFFICIENT_STOCK');

    const ref1 = first.body.reference as string;
    const token1 = first.body.accessToken as string;

    // Désactivation manuelle pendant qu'une commande tient la réservation :
    // l'annulation libère le stock mais ne repasse PAS un INACTIVE à ACTIVE.
    await ctx.prisma.ticketType.update({
      where: { id: ttId },
      data: { status: TicketTypeStatus.INACTIVE },
    });
    const cancelWhileInactive = await request(ctx.server)
      .post(`/api/v1/orders/${ref1}/cancel`)
      .set('x-order-access-token', token1);
    expect(cancelWhileInactive.status).toBe(200);

    tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: ttId } });
    expect(tt.quantityReserved).toBe(0);
    expect(tt.status).toBe(TicketTypeStatus.INACTIVE);

    const onInactive = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: ttId,
      quantity: 1,
    });
    expect(onInactive.status).toBe(409);
    expect(onInactive.body.code).toBe('TICKET_TYPE_UNAVAILABLE');
    tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: ttId } });
    expect(tt.status).toBe(TicketTypeStatus.INACTIVE);

    // Réactivation par l'organisateur : vente + épuisement -> SOLD_OUT, annulation -> retour AUTO à ACTIVE.
    await ctx.prisma.ticketType.update({
      where: { id: ttId },
      data: { status: TicketTypeStatus.ACTIVE },
    });
    const second = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: ttId,
      quantity: 2,
    });
    expect(second.status).toBe(201);
    tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: ttId } });
    expect(tt.status).toBe(TicketTypeStatus.SOLD_OUT);

    const cancelSecond = await request(ctx.server)
      .post(`/api/v1/orders/${second.body.reference}/cancel`)
      .set('x-order-access-token', second.body.accessToken as string);
    expect(cancelSecond.status).toBe(200);
    tt = await ctx.prisma.ticketType.findUniqueOrThrow({ where: { id: ttId } });
    expect(tt.status).toBe(TicketTypeStatus.ACTIVE);

    const third = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: ttId,
      quantity: 1,
    });
    expect(third.status).toBe(201);
  }, 60_000);

  it('commission organisateur : commissionRateBps=500 avec promo -> commissionAmount persisté, totalAmount inchangé', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 10 });
    await ctx.prisma.organizer.update({
      where: { id: fixture.organizerId },
      data: { commissionRateBps: 500 },
    });
    await ctx.prisma.promoCode.create({
      data: {
        eventId: fixture.eventId,
        code: 'COMM10',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 10,
      },
    });

    const res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      quantity: 2,
      promoCode: 'COMM10',
    });
    expect(res.status).toBe(201);
    // subtotal 20 000, discount 2 000, net 18 000 -> commission floor(18 000 * 500 / 10 000) = 900
    expect(res.body.subtotalAmount).toBe(20_000);
    expect(res.body.discountAmount).toBe(2_000);
    expect(res.body.commissionAmount).toBe(900);
    expect(res.body.feeAmount).toBe(0);
    expect(res.body.totalAmount).toBe(18_000);

    const db = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: res.body.reference as string },
    });
    expect(db.commissionAmount).toBe(900);
    expect(db.totalAmount).toBe(18_000);
  }, 60_000);

  it('événement annulé (CANCELLED) : refus de vente (pas PUBLISHED) avec événement non payable', async () => {
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 5 });
    await ctx.prisma.event.update({
      where: { id: fixture.eventId },
      data: { status: EventStatus.CANCELLED },
    });
    const res = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
    });
    expect(res.status).toBe(409);
    expect(await ctx.prisma.order.count()).toBe(0);
  });
});
