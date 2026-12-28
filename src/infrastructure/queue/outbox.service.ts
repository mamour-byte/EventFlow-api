import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import type { TransactionContext } from '../database/prisma.service';

export interface OutboxMessageInput {
  type: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  deduplicationKey?: string;
}

export interface OutboxDeliveryContext {
  eventId: string;
  type: string;
  attempt: number;
}

export type OutboxHandler = (
  payload: unknown,
  context: OutboxDeliveryContext,
) => Promise<void>;

/**
 * Transactional Outbox registry & producer.
 * Producers MUST call enqueue/enqueueMany inside their business transaction.
 */
@Injectable()
export class OutboxService {
  private readonly handlers = new Map<string, Set<OutboxHandler>>();

  async enqueue(
    tx: TransactionContext,
    message: OutboxMessageInput,
  ): Promise<void> {
    await tx.outboxEvent.createMany({
      data: [
        {
          type: message.type,
          aggregateType: message.aggregateType,
          aggregateId: message.aggregateId,
          payload: message.payload as Prisma.InputJsonValue,
          deduplicationKey: message.deduplicationKey ?? null,
        },
      ],
      skipDuplicates: true,
    });
  }

  async enqueueMany(
    tx: TransactionContext,
    messages: OutboxMessageInput[],
  ): Promise<void> {
    if (messages.length === 0) return;
    await tx.outboxEvent.createMany({
      data: messages.map((message) => ({
        type: message.type,
        aggregateType: message.aggregateType,
        aggregateId: message.aggregateId,
        payload: message.payload as Prisma.InputJsonValue,
        deduplicationKey: message.deduplicationKey ?? null,
      })),
      skipDuplicates: true,
    });
  }

  on(type: string, handler: OutboxHandler): () => void {
    const existing = this.handlers.get(type) ?? new Set<OutboxHandler>();
    existing.add(handler);
    this.handlers.set(type, existing);
    return () => {
      existing.delete(handler);
    };
  }

  getHandlers(type: string): OutboxHandler[] {
    return [...(this.handlers.get(type) ?? [])];
  }
}
