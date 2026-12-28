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
  REFUND_SUCCEEDED_EVENT,
  TICKETS_ISSUED_EVENT,
} from '../../shared/events/outbox-event-types';
import { MAILER_PORT } from './mailer.port';
import type { MailAttachment, MailerPort } from './mailer.port';

const issuedPayloadSchema = z.object({
  orderId: z.string().uuid(),
});

const orderEventPayloadSchema = z.object({
  orderId: z.string().uuid(),
});

const refundSucceededPayloadSchema = z.object({
  refundId: z.string().uuid(),
  orderId: z.string().uuid(),
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMoney(amount: number, currency: string): string {
  const formatted = Math.trunc(amount)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${formatted} ${currency}`;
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
      this.outbox.on(ORDER_EXPIRED_EVENT, async (payload) => {
        await this.sendOrderClosedEmail(payload, 'EXPIRED');
      }),
    );
    this.unsubscribers.push(
      this.outbox.on(ORDER_CANCELLED_EVENT, async (payload) => {
        await this.sendOrderClosedEmail(payload, 'CANCELLED');
      }),
    );
    this.unsubscribers.push(
      this.outbox.on(REFUND_SUCCEEDED_EVENT, async (payload) => {
        await this.sendRefundSucceededEmail(payload);
      }),
    );
  }

  onModuleDestroy(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe();
    }
  }

  private async sendOrderClosedEmail(
    payload: unknown,
    kind: 'EXPIRED' | 'CANCELLED',
  ): Promise<void> {
    const parsed = orderEventPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(
        `Payload ${kind === 'EXPIRED' ? ORDER_EXPIRED_EVENT : ORDER_CANCELLED_EVENT} invalide: ${parsed.error.message}`,
      );
    }

    const order = await this.prisma.order.findUnique({
      where: { id: parsed.data.orderId },
      include: { event: { select: { title: true } } },
    });
    if (!order) {
      throw new Error(
        `Commande introuvable pour envoi email ${kind}: ${parsed.data.orderId}`,
      );
    }

    const ref = escapeHtml(order.reference);
    const name = escapeHtml(order.buyerName);
    const title = escapeHtml(order.event.title);
    const total = escapeHtml(formatMoney(order.totalAmount, order.currency));

    const html =
      kind === 'CANCELLED'
        ? [
            '<!DOCTYPE html>',
            '<html lang="fr"><body style="font-family: sans-serif; color: #111827;">',
            `<h2>Bonjour ${name},</h2>`,
            `<p>Votre commande <strong>${ref}</strong> pour l'événement <strong>${title}</strong> a bien été <strong>annulée</strong>.</p>`,
            `<p>Montant de la commande : <strong>${total}</strong> (dont réduction : ${escapeHtml(formatMoney(order.discountAmount, order.currency))}).</p>`,
            '<p>Les billets qui étaient réservés pour cette commande ont été immédiatement remis en vente. Aucun montant n\'a été débité pour cette commande (ou l\'autorisation de paiement a été annulée).</p>',
            '<p>Vous pouvez passer une nouvelle commande à tout moment sur EventFlow tant que l\'événement est ouvert à la vente.</p>',
            '<p>À bientôt,<br/>L\'équipe EventFlow</p>',
            '</body></html>',
          ].join('\n')
        : [
            '<!DOCTYPE html>',
            '<html lang="fr"><body style="font-family: sans-serif; color: #111827;">',
            `<h2>Bonjour ${name},</h2>`,
            `<p>Le délai de paiement de votre commande <strong>${ref}</strong> pour l'événement <strong>${title}</strong> est arrivé à expiration.</p>`,
            `<p>Montant qui était attendu : <strong>${total}</strong>.</p>`,
            '<p>Conformément à nos conditions de vente, la réservation temporaire de vos billets a été libérée et les places ont été remises en vente. Aucun paiement n\'a été débité sur cette commande expirée.</p>',
            '<p>Si vous souhaitez toujours participer, nous vous invitons à créer une nouvelle commande sur EventFlow (sous réserve de disponibilité des billets).</p>',
            '<p>À bientôt,<br/>L\'équipe EventFlow</p>',
            '</body></html>',
          ].join('\n');

    await this.mailer.sendMail({
      to: order.buyerEmail,
      subject:
        kind === 'CANCELLED'
          ? `Confirmation d'annulation de votre commande ${order.reference} — EventFlow`
          : `Expiration de votre commande ${order.reference} — EventFlow`,
      html,
    });
  }

  private async sendRefundSucceededEmail(payload: unknown): Promise<void> {
    const parsed = refundSucceededPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(
        `Payload ${REFUND_SUCCEEDED_EVENT} invalide: ${parsed.error.message}`,
      );
    }

    const [refund, order, sumAgg] = await Promise.all([
      this.prisma.refund.findUnique({
        where: { id: parsed.data.refundId },
      }),
      this.prisma.order.findUnique({
        where: { id: parsed.data.orderId },
        include: { event: { select: { title: true } } },
      }),
      this.prisma.refund.aggregate({
        where: { orderId: parsed.data.orderId, status: 'SUCCEEDED' },
        _sum: { amount: true },
      }),
    ]);

    if (!refund || !order || refund.orderId !== order.id) {
      throw new Error(
        `Remboursement ou commande introuvable pour email refund.succeeded: ${parsed.data.refundId}`,
      );
    }

    const totalRefunded = sumAgg._sum.amount ?? refund.amount;
    const ref = escapeHtml(order.reference);
    const name = escapeHtml(order.buyerName);
    const title = escapeHtml(order.event.title);
    const refundAmount = escapeHtml(
      formatMoney(refund.amount, refund.currency),
    );
    const totalRefundedText = escapeHtml(
      formatMoney(totalRefunded, refund.currency),
    );

    const html = [
      '<!DOCTYPE html>',
      '<html lang="fr"><body style="font-family: sans-serif; color: #111827;">',
      `<h2>Bonjour ${name},</h2>`,
      `<p>Nous vous confirmons le remboursement d'un montant de <strong>${refundAmount}</strong> concernant votre commande <strong>${ref}</strong> pour l'événement <strong>${title}</strong>.</p>`,
      `<p>Montant total déjà remboursé sur cette commande : <strong>${totalRefundedText}</strong>.</p>`,
      '<p>Les billets concernés par ce remboursement ne sont plus valides pour l\'accès à l\'événement (leur QR code est désormais refusé à l\'entrée).</p>',
      '<p><strong>Délai de crédit Mobile Money :</strong> le montant est recrédité sur votre compte Wave, Orange Money ou Free Money. Selon les délais de traitement de votre opérateur au Sénégal, ce crédit apparaît généralement immédiatement et au plus tard sous <strong>24 à 72 heures ouvrées</strong>.</p>',
      '<p>Si vous ne constatez pas le crédit passé ce délai, contactez le support EventFlow en indiquant votre référence de commande.</p>',
      '<p>Cordialement,<br/>L\'équipe EventFlow</p>',
      '</body></html>',
    ].join('\n');

    await this.mailer.sendMail({
      to: order.buyerEmail,
      subject: `Confirmation de remboursement — commande ${order.reference}`,
      html,
    });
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
