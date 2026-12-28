import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../database/prisma.service';
import { OutboxService } from './outbox.service';

interface ClaimedOutboxRow {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
}

const MAX_ATTEMPTS = 20;
const LOCK_TIMEOUT_MINUTES = 5;
const BATCH_SIZE = 20;

@Injectable()
export class OutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<number> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    if (this.config.get('OUTBOX_WORKER_ENABLED', { infer: true })) {
      this.timer = setInterval(() => {
        void this.triggerSafe();
      }, 1_000);
      this.timer.unref();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
  }

  private async triggerSafe(): Promise<void> {
    try {
      await this.runOnce();
    } catch (error) {
      this.logger.error(
        `Outbox worker tick failed: ${error instanceof Error ? error.message : 'erreur inconnue'}`,
      );
    }
  }

  /**
   * Claims and processes one batch. Never runs concurrently within this worker instance.
   * Returns the number of claimed events.
   */
  runOnce(batchSize = BATCH_SIZE): Promise<number> {
    if (this.running && this.inFlight) {
      return this.inFlight;
    }
    this.running = true;
    this.inFlight = this.processBatch(batchSize).finally(() => {
      this.running = false;
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Waits until there are no PENDING/PROCESSING events due (useful for deterministic tests).
   */
  async drain(maxRounds = 50): Promise<void> {
    for (let round = 0; round < maxRounds; round++) {
      const claimed = await this.runOnce();
      if (claimed === 0) return;
    }
  }

  private async processBatch(batchSize: number): Promise<number> {
    // 1. Short claim transaction: FOR UPDATE SKIP LOCKED guarantees multi-instance safety.
    const claimed = await this.prisma.withTransaction(async (tx) => {
      const rows = await tx.$queryRaw<ClaimedOutboxRow[]>(Prisma.sql`
        SELECT "id", "type", "payload", "attempts"
        FROM "OutboxEvent"
        WHERE (
          ("status" = 'PENDING' AND "nextAttemptAt" <= now())
          OR ("status" = 'PROCESSING' AND "lockedAt" < now() - (${LOCK_TIMEOUT_MINUTES} * interval '1 minute'))
        )
        ORDER BY "createdAt" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `);
      if (rows.length === 0) return [];
      await tx.outboxEvent.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { status: 'PROCESSING', lockedAt: new Date() },
      });
      return rows;
    });

    // 2. Execute handlers outside DB transactions (they may do I/O, PDFs, email, etc.).
    for (const event of claimed) {
      await this.processOne(event);
    }

    return claimed.length;
  }

  private async processOne(event: ClaimedOutboxRow): Promise<void> {
    const handlers = this.outbox.getHandlers(event.type);
    try {
      if (handlers.length === 0) {
        throw new Error(`Aucun handler Outbox enregistré pour le type "${event.type}"`);
      }
      for (const handler of handlers) {
        await handler(event.payload, {
          eventId: event.id,
          type: event.type,
          attempt: event.attempts + 1,
        });
      }

      await this.prisma.outboxEvent.updateMany({
        where: { id: event.id, status: 'PROCESSING' },
        data: {
          status: 'PUBLISHED',
          publishedAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      });
    } catch (error) {
      const attempts = event.attempts + 1;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
      const failedPermanently = attempts >= MAX_ATTEMPTS;
      // Exponential backoff capped at 60s
      const backoffMs = Math.min(60_000, 500 * 2 ** Math.min(attempts - 1, 7));

      this.logger.warn(
        `Outbox event ${event.id} (${event.type}) attempt ${attempts} failed: ${message}`,
      );

      await this.prisma.outboxEvent.updateMany({
        where: { id: event.id },
        data: {
          status: failedPermanently ? 'FAILED' : 'PENDING',
          attempts,
          nextAttemptAt: new Date(Date.now() + backoffMs),
          lockedAt: null,
          lastError: message,
          ...(failedPermanently ? {} : {}),
        },
      });
    }
  }
}
