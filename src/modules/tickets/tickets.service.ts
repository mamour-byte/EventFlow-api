import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { z } from 'zod';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {
  OrderStatus,
  Prisma,
  TicketStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/queue/outbox.service';
import { STORAGE_PORT } from '../../infrastructure/storage/storage.port';
import type { StoragePort } from '../../infrastructure/storage/storage.port';
import {
  ORDER_PAID_EVENT,
  TICKETS_ISSUED_EVENT,
} from '../../shared/events/outbox-event-types';
import {
  randomCrockford,
  randomToken,
  safeEqualHash,
  sha256,
} from '../../shared/utils/crypto.util';
import { TicketNotValidException } from '../../shared/errors/domain.exception';

const orderPaidPayloadSchema = z.object({
  orderId: z.string().uuid(),
});

export interface QrTicketPayload {
  v: 1;
  code: string;
  token: string;
}

@Injectable()
export class TicketsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TicketsService.name);
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.outbox.on(
      ORDER_PAID_EVENT,
      async (payload) => {
        await this.handleOrderPaid(payload);
      },
    );
  }

  onModuleDestroy(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  async handleOrderPaid(payload: unknown): Promise<void> {
    const parsed = orderPaidPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(
        `Payload ${ORDER_PAID_EVENT} invalide: ${parsed.error.message}`,
      );
    }
    await this.issueForOrder(parsed.data.orderId);
  }

  /**
   * Idempotent ticket issuance for a PAID order.
   * - Locks the Order row FOR UPDATE to serialize concurrent workers/replays.
   * - Generates raw QR tokens ONLY in memory for this run, stores sha256(token) only.
   * - Renders PDF + QR images locally and persists via StoragePort before committing
   *   pdfStorageKey (no network calls; local file IO only).
   * - Enqueues 'tickets.issued' in Outbox in the same transaction.
   */
  async issueForOrder(orderId: string): Promise<void> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.prisma.withTransaction(
          async (tx) => {
            await tx.$queryRaw(Prisma.sql`
              SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE
            `);

            const order = await tx.order.findUnique({
              where: { id: orderId },
              include: {
                event: true,
                items: { include: { tickets: true } },
              },
            });
            if (!order || order.status !== OrderStatus.PAID) {
              return;
            }

            const alreadyComplete =
              order.items.length > 0 &&
              order.items.every(
                (item) =>
                  item.tickets.length === item.quantity &&
                  item.tickets.every((t) => Boolean(t.pdfStorageKey)),
              );

            if (!alreadyComplete) {
              for (const item of order.items) {
                const missingCount = Math.max(
                  0,
                  item.quantity - item.tickets.length,
                );
                for (let i = 0; i < missingCount; i++) {
                  const rawToken = randomToken(32);
                  const qrTokenHash = sha256(rawToken);
                  const publicCode = `EF-${randomCrockford(12)}`;
                  const pdfStorageKey = `tickets/${publicCode}.pdf`;

                  const qrPayload: QrTicketPayload = {
                    v: 1,
                    code: publicCode,
                    token: rawToken,
                  };

                  const qrPng = await QRCode.toBuffer(JSON.stringify(qrPayload), {
                    errorCorrectionLevel: 'M',
                    margin: 1,
                    width: 320,
                    type: 'png',
                  });

                  const pdfBuffer = await this.buildTicketPdf({
                    eventTitle: order.event.title,
                    startsAt: order.event.startsAt,
                    venueName: order.event.venueName,
                    city: order.event.city,
                    orderReference: order.reference,
                    ticketName: item.ticketName,
                    attendeeName: order.buyerName,
                    attendeeEmail: order.buyerEmail,
                    publicCode,
                    qrPng,
                  });

                  // Save files before committing metadata
                  await this.storage.save(
                    pdfStorageKey,
                    pdfBuffer,
                    'application/pdf',
                  );
                  await this.storage.save(
                    `tickets/${publicCode}.qr.png`,
                    qrPng,
                    'image/png',
                  );

                  await tx.ticket.create({
                    data: {
                      eventId: order.eventId,
                      orderItemId: item.id,
                      publicCode,
                      qrTokenHash,
                      pdfStorageKey,
                      attendeeName: order.buyerName,
                      attendeeEmail: order.buyerEmail,
                      status: TicketStatus.ACTIVE,
                    },
                  });
                }
              }
            }

            await this.outbox.enqueue(tx, {
              type: TICKETS_ISSUED_EVENT,
              aggregateType: 'Order',
              aggregateId: order.id,
              payload: { orderId: order.id, reference: order.reference },
              deduplicationKey: `tickets.issued:${order.id}`,
            });
          },
          { timeoutMs: 30_000 },
        );
        return;
      } catch (error) {
        const isCollision =
          (error as { code?: string } | null)?.code === 'P2002';
        if (isCollision && attempt < maxAttempts) {
          this.logger.warn(
            `Collision de code public billet (tentative ${attempt}/${maxAttempts}), nouvel essai.`,
          );
          continue;
        }
        throw error;
      }
    }
  }

  async getPublicTicketInfo(publicCode: string): Promise<Record<string, unknown>> {
    const ticket = await this.prisma.ticket.findUnique({
      where: { publicCode },
      select: {
        publicCode: true,
        status: true,
        issuedAt: true,
        checkedInAt: true,
        orderItem: { select: { ticketName: true } },
        event: {
          select: {
            title: true,
            startsAt: true,
            endsAt: true,
            venueName: true,
            city: true,
            timezone: true,
          },
        },
      },
    });
    if (!ticket) {
      throw new NotFoundException({
        code: 'TICKET_NOT_FOUND',
        message: 'Billet introuvable.',
      });
    }
    return {
      publicCode: ticket.publicCode,
      status: ticket.status,
      ticketName: ticket.orderItem.ticketName,
      issuedAt: ticket.issuedAt.toISOString(),
      checkedInAt: ticket.checkedInAt ? ticket.checkedInAt.toISOString() : null,
      event: {
        title: ticket.event.title,
        startsAt: ticket.event.startsAt.toISOString(),
        endsAt: ticket.event.endsAt.toISOString(),
        venueName: ticket.event.venueName,
        city: ticket.event.city,
        timezone: ticket.event.timezone,
      },
    };
  }

  async getTicketPdf(publicCode: string, token: string | undefined): Promise<Buffer> {
    if (!token) {
      throw new UnauthorizedException('Token du billet manquant.');
    }
    const ticket = await this.prisma.ticket.findUnique({
      where: { publicCode },
      select: { qrTokenHash: true, pdfStorageKey: true, status: true },
    });
    if (
      !ticket ||
      !safeEqualHash(sha256(token), ticket.qrTokenHash)
    ) {
      throw new UnauthorizedException('Token du billet invalide.');
    }
    if (
      ticket.status !== TicketStatus.ACTIVE &&
      ticket.status !== TicketStatus.CHECKED_IN
    ) {
      throw new TicketNotValidException();
    }
    if (!ticket.pdfStorageKey) {
      throw new NotFoundException('PDF du billet non encore généré.');
    }
    return this.storage.read(ticket.pdfStorageKey);
  }

  /**
   * Download a ticket PDF via the parent order (caller verified by x-order-access-token).
   * Refuses a ticket belonging to another order (404) or a non-usable ticket (409 TICKET_NOT_VALID).
   */
  async getOrderTicketPdf(orderId: string, publicCode: string): Promise<Buffer> {
    const ticket = await this.prisma.ticket.findUnique({
      where: { publicCode },
      select: {
        status: true,
        pdfStorageKey: true,
        orderItem: { select: { orderId: true } },
      },
    });
    if (!ticket || ticket.orderItem.orderId !== orderId) {
      throw new NotFoundException({
        code: 'TICKET_NOT_FOUND',
        message: 'Billet introuvable sur cette commande.',
      });
    }
    if (
      ticket.status !== TicketStatus.ACTIVE &&
      ticket.status !== TicketStatus.CHECKED_IN
    ) {
      throw new TicketNotValidException();
    }
    if (!ticket.pdfStorageKey) {
      throw new NotFoundException('PDF du billet non encore généré.');
    }
    return this.storage.read(ticket.pdfStorageKey);
  }

  verifyQrPayload(qrText: string): Promise<Record<string, unknown>> {
    let parsed: QrTicketPayload;
    try {
      parsed = JSON.parse(qrText) as QrTicketPayload;
    } catch {
      return Promise.resolve({ valid: false, reason: 'INVALID_QR_JSON' });
    }
    if (parsed?.v !== 1 || !parsed.code || !parsed.token) {
      return Promise.resolve({ valid: false, reason: 'INVALID_QR_FORMAT' });
    }
    return this.prisma.ticket
      .findUnique({
        where: { publicCode: parsed.code },
        select: { publicCode: true, qrTokenHash: true, status: true },
      })
      .then((ticket) => {
        if (
          !ticket ||
          !safeEqualHash(sha256(parsed.token), ticket.qrTokenHash)
        ) {
          return { valid: false, reason: 'TOKEN_MISMATCH' };
        }
        return {
          valid: ticket.status === TicketStatus.ACTIVE,
          publicCode: ticket.publicCode,
          status: ticket.status,
        };
      });
  }

  private buildTicketPdf(input: {
    eventTitle: string;
    startsAt: Date;
    venueName: string | null;
    city: string | null;
    orderReference: string;
    ticketName: string;
    attendeeName: string;
    attendeeEmail: string;
    publicCode: string;
    qrPng: Buffer;
  }): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A5', margin: 36 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc
        .fontSize(18)
        .fillColor('#111827')
        .text('EventFlow — Billet', { align: 'left' });
      doc.moveDown(0.5);
      doc.fontSize(15).text(input.eventTitle);
      doc.moveDown(0.4);
      doc
        .fontSize(10)
        .fillColor('#374151')
        .text(`Date : ${input.startsAt.toISOString()}`)
        .text(
          `Lieu : ${[input.venueName, input.city].filter(Boolean).join(', ') || 'En ligne'}`,
        )
        .text(`Commande : ${input.orderReference}`)
        .text(`Billet : ${input.ticketName}`)
        .text(`Participant : ${input.attendeeName} (${input.attendeeEmail})`);

      doc.moveDown(1);
      doc
        .fontSize(13)
        .fillColor('#111827')
        .text(`Code : ${input.publicCode}`);

      doc.image(input.qrPng, { fit: [160, 160], align: 'center' });
      doc
        .fontSize(8)
        .fillColor('#6B7280')
        .text('Présentez ce QR code à l\'entrée de l\'événement.', {
          align: 'center',
        });
      doc.end();
    });
  }
}
