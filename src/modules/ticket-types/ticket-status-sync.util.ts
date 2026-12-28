import { Prisma } from '../../generated/prisma/client.js';
import type { TransactionContext } from '../../infrastructure/database/prisma.service';

/**
 * Keeps TicketType.status consistent between ACTIVE and SOLD_OUT based on remaining stock.
 * Never touches INACTIVE rows (manual organizer deactivation).
 * Must be called inside the same transaction as quantity mutations.
 */
export async function syncTicketTypeSaleStatus(
  tx: TransactionContext,
  ticketTypeIds: string[],
): Promise<void> {
  if (ticketTypeIds.length === 0) return;
  await tx.$executeRaw(Prisma.sql`
    UPDATE "TicketType"
    SET "status" = CASE
          WHEN ("quantityTotal" - "quantitySold" - "quantityReserved") <= 0 THEN 'SOLD_OUT'::"TicketTypeStatus"
          ELSE 'ACTIVE'::"TicketTypeStatus"
        END,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = ANY(${ticketTypeIds}::uuid[])
      AND "status" IN ('ACTIVE', 'SOLD_OUT')
      AND (
        (("quantityTotal" - "quantitySold" - "quantityReserved") <= 0 AND "status" = 'ACTIVE')
        OR
        (("quantityTotal" - "quantitySold" - "quantityReserved") > 0 AND "status" = 'SOLD_OUT')
      )
  `);
}
