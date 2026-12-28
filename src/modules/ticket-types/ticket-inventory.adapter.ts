import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import type { TransactionContext } from '../../infrastructure/database/prisma.service';
import type {
  StockQuantityItem,
  TicketInventoryPort,
} from '../orders/application/ports/ticket-inventory.port';
import {
  InsufficientStockException,
  TicketTypeUnavailableException,
} from '../../shared/errors/domain.exception';
import { syncTicketTypeSaleStatus } from './ticket-status-sync.util';

interface TicketTypeStockRow {
  quantityTotal: number;
  quantitySold: number;
  quantityReserved: number;
  status: string;
}

function normalizeAndSort(
  items: StockQuantityItem[],
): StockQuantityItem[] {
  const merged = new Map<string, number>();
  for (const item of items) {
    merged.set(item.ticketTypeId, (merged.get(item.ticketTypeId) ?? 0) + item.quantity);
  }
  return [...merged.entries()]
    .map(([ticketTypeId, quantity]) => ({ ticketTypeId, quantity }))
    .sort((a, b) => a.ticketTypeId.localeCompare(b.ticketTypeId));
}

@Injectable()
export class PrismaTicketInventoryAdapter implements TicketInventoryPort {
  async reserveStock(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    const normalized = normalizeAndSort(items);
    for (const item of normalized) {
      const affected = await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantityReserved" = "quantityReserved" + ${item.quantity},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
          AND "status" IN ('ACTIVE', 'SOLD_OUT')
          AND ("quantitySold" + "quantityReserved" + ${item.quantity}) <= "quantityTotal"
      `);

      if (affected !== 1) {
        const rows = await tx.$queryRaw<TicketTypeStockRow[]>(Prisma.sql`
          SELECT "quantityTotal", "quantitySold", "quantityReserved", "status"::text AS "status"
          FROM "TicketType"
          WHERE "id" = ${item.ticketTypeId}::uuid
        `);
        const row = rows[0];
        if (!row || row.status === 'INACTIVE') {
          throw new TicketTypeUnavailableException(
            "Ce type de billet n'est plus disponible à la vente.",
            { ticketTypeId: item.ticketTypeId },
          );
        }
        const available = Math.max(
          0,
          row.quantityTotal - row.quantitySold - row.quantityReserved,
        );
        throw new InsufficientStockException([
          {
            ticketTypeId: item.ticketTypeId,
            requestedQuantity: item.quantity,
            availableQuantity: available,
          },
        ]);
      }
    }
    await syncTicketTypeSaleStatus(
      tx,
      normalized.map((i) => i.ticketTypeId),
    );
  }

  async confirmReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    const normalized = normalizeAndSort(items);
    for (const item of normalized) {
      const affected = await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantityReserved" = "quantityReserved" - ${item.quantity},
            "quantitySold" = "quantitySold" + ${item.quantity},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
          AND "quantityReserved" >= ${item.quantity}
      `);
      if (affected !== 1) {
        throw new InsufficientStockException([
          {
            ticketTypeId: item.ticketTypeId,
            requestedQuantity: item.quantity,
            availableQuantity: 0,
          },
        ]);
      }
    }
    await syncTicketTypeSaleStatus(
      tx,
      normalized.map((i) => i.ticketTypeId),
    );
  }

  async releaseReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    const normalized = normalizeAndSort(items);
    for (const item of normalized) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantityReserved" = GREATEST(0, "quantityReserved" - ${item.quantity}),
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
      `);
    }
    await syncTicketTypeSaleStatus(
      tx,
      normalized.map((i) => i.ticketTypeId),
    );
  }

  async trySellAvailableStock(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<boolean> {
    const normalized = normalizeAndSort(items);
    for (const item of normalized) {
      const affected = await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantitySold" = "quantitySold" + ${item.quantity},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
          AND "status" IN ('ACTIVE', 'SOLD_OUT')
          AND ("quantitySold" + "quantityReserved" + ${item.quantity}) <= "quantityTotal"
      `);
      if (affected !== 1) {
        return false;
      }
    }
    await syncTicketTypeSaleStatus(
      tx,
      normalized.map((i) => i.ticketTypeId),
    );
    return true;
  }

  async restockRefunded(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    const normalized = normalizeAndSort(items).filter((i) => i.quantity > 0);
    for (const item of normalized) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantitySold" = GREATEST(0, "quantitySold" - ${item.quantity}),
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
      `);
    }
    await syncTicketTypeSaleStatus(
      tx,
      normalized.map((i) => i.ticketTypeId),
    );
  }
}
