import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  EventStatus,
  OrganizerStatus,
  PrismaClient,
  TicketTypeStatus,
} from '../src/generated/prisma/client.js';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL manquant dans les variables d’environnement.');
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log: ['error'],
  });

  try {
    const organizer = await prisma.organizer.upsert({
      where: { slug: 'demo-events-sn' },
      update: { status: OrganizerStatus.ACTIVE },
      create: {
        name: 'Demo Events Sénégal',
        slug: 'demo-events-sn',
        contactEmail: 'contact@demo-events.sn',
        status: OrganizerStatus.ACTIVE,
      },
    });

    const category = await prisma.category.upsert({
      where: { slug: 'concerts' },
      update: { isActive: true },
      create: {
        name: 'Concerts & Festivals',
        slug: 'concerts',
      },
    });

    const now = new Date();
    const startsAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const endsAt = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000);

    const event = await prisma.event.upsert({
      where: {
        organizerId_slug: { organizerId: organizer.id, slug: 'festival-dakar-demo' },
      },
      update: {
        status: EventStatus.PUBLISHED,
        publishedAt: now,
        startsAt,
        endsAt,
      },
      create: {
        organizerId: organizer.id,
        categoryId: category.id,
        title: 'Festival Dakar Demo',
        slug: 'festival-dakar-demo',
        description: 'Événement de démonstration local EventFlow (billets Standard & VIP).',
        status: EventStatus.PUBLISHED,
        venueName: 'Place du Souvenir Africain',
        city: 'Dakar',
        startsAt,
        endsAt,
        publishedAt: now,
      },
    });

    const standard = await prisma.ticketType.upsert({
      where: { eventId_name: { eventId: event.id, name: 'Standard' } },
      update: {
        price: 10_000,
        status: TicketTypeStatus.ACTIVE,
      },
      create: {
        eventId: event.id,
        name: 'Standard',
        description: 'Pass Standard 1 jour',
        price: 10_000,
        currency: 'XOF',
        quantityTotal: 100,
        minPerOrder: 1,
        maxPerOrder: 10,
        status: TicketTypeStatus.ACTIVE,
      },
    });

    const vip = await prisma.ticketType.upsert({
      where: { eventId_name: { eventId: event.id, name: 'VIP' } },
      update: {
        price: 25_000,
        status: TicketTypeStatus.ACTIVE,
      },
      create: {
        eventId: event.id,
        name: 'VIP',
        description: 'Accès VIP + espace lounge',
        price: 25_000,
        currency: 'XOF',
        quantityTotal: 10,
        minPerOrder: 1,
        maxPerOrder: 10,
        status: TicketTypeStatus.ACTIVE,
      },
    });

    // Never print DATABASE_URL (contains credentials).
    console.log(
      JSON.stringify(
        {
          organizerId: organizer.id,
          eventId: event.id,
          standardTicketTypeId: standard.id,
          vipTicketTypeId: vip.id,
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    'Seed échoué:',
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
