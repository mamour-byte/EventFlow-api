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
    for (const item of normalizeAndSort(items)) {
      const affected = await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantityReserved" = "quantityReserved" + ${item.quantity},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
          AND "status" = 'ACTIVE'
          AND ("quantitySold" + "quantityReserved" + ${item.quantity}) <= "quantityTotal"
      `);

      if (affected !== 1) {
        const rows = await tx.$queryRaw<TicketTypeStockRow[]>(Prisma.sql`
          SELECT "quantityTotal", "quantitySold", "quantityReserved", "status"::text AS "status"
          FROM "TicketType"
          WHERE "id" = ${item.ticketTypeId}::uuid
        `);
        const row = rows[0];
        if (!row || row.status !== 'ACTIVE') {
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
  }

  async confirmReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    for (const item of normalizeAndSort(items)) {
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
  }

  async releaseReservation(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<void> {
    for (const item of normalizeAndSort(items)) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantityReserved" = GREATEST(0, "quantityReserved" - ${item.quantity}),
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
      `);
    }
  }

  async trySellAvailableStock(
    tx: TransactionContext,
    items: StockQuantityItem[],
  ): Promise<boolean> {
    for (const item of normalizeAndSort(items)) {
      const affected = await tx.$executeRaw(Prisma.sql`
        UPDATE "TicketType"
        SET "quantitySold" = "quantitySold" + ${item.quantity},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${item.ticketTypeId}::uuid
          AND "status" = 'ACTIVE'
          AND ("quantitySold" + "quantityReserved" + ${item.quantity}) <= "quantityTotal"
      `);
      if (affected !== 1) {
        return false;
      }
    }
    return true;
  }
}
