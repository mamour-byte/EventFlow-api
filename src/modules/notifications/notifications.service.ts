import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/queue/outbox.service';
import { STORAGE_PORT } from '../../infrastructure/storage/storage.port';
import type { StoragePort } from '../../infrastructure/storage/storage.port';
import {
  ORDER_CANCELLED_EVENT,
  ORDER_EXPIRED_EVENT,
  TICKETS_ISSUED_EVENT,
} from '../../shared/events/outbox-event-types';
import { MAILER_PORT } from './mailer.port';
import type { MailAttachment, MailerPort } from './mailer.port';

const issuedPayloadSchema = z.object({
  orderId: z.string().uuid(),
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    @Inject(MAILER_PORT) private readonly mailer: MailerPort,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  onModuleInit(): void {
    this.unsubscribers.push(
      this.outbox.on(TICKETS_ISSUED_EVENT, async (payload) => {
        await this.sendTicketsEmail(payload);
      }),
    );
    this.unsubscribers.push(
      this.outbox.on(ORDER_EXPIRED_EVENT, async () => {
        // Informational event logged in Outbox; cancellation/expiry emails optional.
      }),
    );
    this.unsubscribers.push(
      this.outbox.on(ORDER_CANCELLED_EVENT, async () => {
        // Informational event; avoids Outbox retries on unhandled event types.
      }),
    );
  }

  onModuleDestroy(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe();
    }
  }

  private async sendTicketsEmail(payload: unknown): Promise<void> {
    const parsed = issuedPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(`Payload tickets.issued invalide: ${parsed.error.message}`);
    }

    const order = await this.prisma.order.findUnique({
      where: { id: parsed.data.orderId },
      include: {
        event: true,
        items: { include: { tickets: true } },
      },
    });
    if (!order) {
      throw new Error(`Commande introuvable pour envoi email: ${parsed.data.orderId}`);
    }

    const tickets = order.items.flatMap((item) =>
      item.tickets.map((t) => ({ publicCode: t.publicCode, ticketName: item.ticketName, pdfStorageKey: t.pdfStorageKey })),
    );
    if (tickets.length === 0) {
      this.logger.warn(
        `Aucun billet trouvé à envoyer pour la commande ${order.reference}`,
      );
      return;
    }

    const attachments: MailAttachment[] = [];
    for (const ticket of tickets) {
      if (!ticket.pdfStorageKey) {
        throw new Error(`PDF manquant pour le billet ${ticket.publicCode}`);
      }
      attachments.push({
        filename: `${ticket.publicCode}.pdf`,
        content: await this.storage.read(ticket.pdfStorageKey),
        contentType: 'application/pdf',
      });
    }

    const itemRows = tickets
      .map(
        (t) =>
          `<li><strong>${escapeHtml(t.publicCode)}</strong> — ${escapeHtml(t.ticketName)}</li>`,
      )
      .join('');

    const html = [
      '<!DOCTYPE html>',
      '<html lang="fr"><body style="font-family: sans-serif; color: #111827;">',
      `<h2>Bonjour ${escapeHtml(order.buyerName)},</h2>`,
      `<p>Merci pour votre achat ! Votre commande <strong>${escapeHtml(order.reference)}</strong> est confirmée.</p>`,
      `<p>Événement : <strong>${escapeHtml(order.event.title)}</strong><br/>`,
      `Date : ${escapeHtml(order.event.startsAt.toISOString())}</p>`,
      `<p>Vos billets (${tickets.length}) :</p><ul>${itemRows}</ul>`,
      '<p>Vous trouverez vos billets PDF (avec QR code) en pièces jointes de cet email.</p>',
      '</body></html>',
    ].join('\n');

    await this.mailer.sendMail({
      to: order.buyerEmail,
      subject: `Vos billets EventFlow — ${order.event.title}`,
      html,
      attachments,
    });
  }
}
