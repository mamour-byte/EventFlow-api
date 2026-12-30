import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PasswordHasher } from '@nestjs/authentication';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import {
  EventStatus,
  OrganizerStatus,
  TicketTypeStatus,
} from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { PAYMENT_GATEWAY } from '../../src/infrastructure/payment/payment-gateway.port';
import { FakePaymentGateway } from '../../src/infrastructure/payment/fake/fake-payment.gateway';
import { OutboxWorker } from '../../src/infrastructure/queue/outbox.worker';
import { ExpireOrderUseCase } from '../../src/modules/orders/application/use-cases/expire-order/expire-order.use-case';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { randomUUID } from 'node:crypto';

export interface TestAppContext {
  app: NestExpressApplication;
  server: Server;
  prisma: PrismaService;
  outboxWorker: OutboxWorker;
  fakeGateway: FakePaymentGateway;
  expireOrderUseCase: ExpireOrderUseCase;
  paymentsService: PaymentsService;
  storageDir: string;
}

export async function bootstrapTestApp(): Promise<TestAppContext> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  })
    // Cheap scrypt cost for tests; production keeps PasswordHasher's logN: 17.
    .overrideProvider(PasswordHasher)
    .useValue(new PasswordHasher({ logN: 10 }))
    .compile();

  const app = moduleFixture.createNestApplication<NestExpressApplication>({
    rawBody: true,
    logger: false,
  });
  configureApp(app);
  await app.init();
  await app.listen(0, '127.0.0.1');

  const storageDir = process.env.STORAGE_DIR;
  if (!storageDir) {
    throw new Error('STORAGE_DIR manquant dans l’environnement de test.');
  }

  return {
    app,
    server: app.getHttpServer() as Server,
    prisma: app.get(PrismaService),
    outboxWorker: app.get(OutboxWorker),
    fakeGateway: app.get(PAYMENT_GATEWAY) as FakePaymentGateway,
    expireOrderUseCase: app.get(ExpireOrderUseCase),
    paymentsService: app.get(PaymentsService),
    storageDir,
  };
}

/**
 * Empties all application tables in eventflow_test between tests.
 * Never runs outside a database named eventflow_test.
 */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  const dbRows = await prisma.$queryRaw<Array<{ db: string }>>`
    SELECT current_database() AS db
  `;
  if (dbRows[0]?.db !== 'eventflow_test') {
    throw new Error(
      `Sécurité: resetDatabase refuse de s'exécuter sur "${dbRows[0]?.db ?? 'inconnue'}" (eventflow_test attendu).`,
    );
  }

  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  `;
  if (tables.length === 0) return;
  const quoted = tables
    .map((t) => `"${t.tablename.replace(/"/g, '""')}"`)
    .join(', ');
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`,
  );
}

export interface EventFixtureOptions {
  standardStock?: number;
  vipStock?: number;
  standardPrice?: number;
  vipPrice?: number;
}

export interface EventFixture {
  organizerId: string;
  eventId: string;
  standardTicketTypeId: string;
  vipTicketTypeId: string | null;
}

export async function createEventFixture(
  prisma: PrismaService,
  options: EventFixtureOptions = {},
): Promise<EventFixture> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const organizer = await prisma.organizer.create({
    data: {
      name: `Organisateur Test ${suffix}`,
      slug: `org-${suffix}`,
      contactEmail: `org-${suffix}@example.sn`,
      status: OrganizerStatus.ACTIVE,
    },
  });

  const now = new Date();
  const event = await prisma.event.create({
    data: {
      organizerId: organizer.id,
      title: `Festival Test ${suffix}`,
      slug: `event-${suffix}`,
      description: 'Événement de test EventFlow',
      status: EventStatus.PUBLISHED,
      venueName: 'Place du Souvenir Africain',
      city: 'Dakar',
      startsAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      endsAt: new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000),
      publishedAt: now,
    },
  });

  const standard = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: 'Standard',
      price: options.standardPrice ?? 10_000,
      currency: 'XOF',
      quantityTotal: options.standardStock ?? 10,
      minPerOrder: 1,
      maxPerOrder: 10,
      status: TicketTypeStatus.ACTIVE,
    },
  });

  let vipTicketTypeId: string | null = null;
  const vipStock = options.vipStock ?? 0;
  if (vipStock > 0) {
    const vip = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: 'VIP',
        price: options.vipPrice ?? 25_000,
        currency: 'XOF',
        quantityTotal: vipStock,
        minPerOrder: 1,
        maxPerOrder: 10,
        status: TicketTypeStatus.ACTIVE,
      },
    });
    vipTicketTypeId = vip.id;
  }

  return {
    organizerId: organizer.id,
    eventId: event.id,
    standardTicketTypeId: standard.id,
    vipTicketTypeId,
  };
}

export interface PostOrderParams {
  eventId: string;
  ticketTypeId: string;
  quantity?: number;
  buyerName?: string;
  buyerEmail?: string;
  method?: 'WAVE' | 'ORANGE_MONEY' | 'FREE_MONEY';
  idempotencyKey?: string;
  promoCode?: string;
}

export function postOrder(server: Server, params: PostOrderParams) {
  const email =
    params.buyerEmail ?? `buyer-${randomUUID()}@example.sn`;
  const req = request(server)
    .post('/api/v1/orders')
    .send({
      eventId: params.eventId,
      items: [
        {
          ticketTypeId: params.ticketTypeId,
          quantity: params.quantity ?? 1,
        },
      ],
      buyerName: params.buyerName ?? 'Client Test',
      buyerEmail: email,
      method: params.method ?? 'WAVE',
      ...(params.promoCode ? { promoCode: params.promoCode } : {}),
    });
  if (params.idempotencyKey !== undefined) {
    req.set('Idempotency-Key', params.idempotencyKey);
  }
  return req;
}

export async function createOrderOk(
  server: Server,
  params: PostOrderParams,
): Promise<{ reference: string; accessToken: string; paymentId: string; txId: string; totalAmount: number }> {
  const res = await postOrder(server, params);
  if (res.status !== 201) {
    throw new Error(
      `Création commande échouée (${res.status}): ${JSON.stringify(res.body)}`,
    );
  }
  const payment = res.body.payments?.[0];
  if (!payment || !payment.id || !payment.providerTransactionId) {
    throw new Error(
      `Paiement non initialisé dans la réponse: ${JSON.stringify(res.body)}`,
    );
  }
  return {
    reference: res.body.reference as string,
    accessToken: res.body.accessToken as string,
    paymentId: payment.id as string,
    txId: payment.providerTransactionId as string,
    totalAmount: res.body.totalAmount as number,
  };
}
