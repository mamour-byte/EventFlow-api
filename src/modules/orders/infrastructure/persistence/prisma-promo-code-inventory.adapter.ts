import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../../generated/prisma/client.js';
import type { PromoDiscountType } from '../../../../generated/prisma/client.js';
import type { TransactionContext } from '../../../../infrastructure/database/prisma.service';
import type {
  PromoCodeInventoryPort,
  ReservedPromoCode,
  ReservePromoCodeInput,
} from '../../application/ports/promo-code-inventory.port';

interface PromoCodeRow {
  id: string;
  code: string;
  discountType: string;
  discountValue: number;
}

@Injectable()
export class PrismaPromoCodeInventoryAdapter implements PromoCodeInventoryPort {
  async reserveRedemption(
    tx: TransactionContext,
    input: ReservePromoCodeInput,
  ): Promise<ReservedPromoCode | null> {
    const rows = await tx.$queryRaw<PromoCodeRow[]>(Prisma.sql`
      UPDATE "PromoCode"
      SET "redemptionsCount" = "redemptionsCount" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "eventId" = ${input.eventId}::uuid
        AND "code" = ${input.code}
        AND "isActive" = true
        AND ("maxRedemptions" IS NULL OR "redemptionsCount" < "maxRedemptions")
        AND ("startsAt" IS NULL OR "startsAt" <= ${input.now})
        AND ("endsAt" IS NULL OR "endsAt" >= ${input.now})
      RETURNING "id", "code", "discountType"::text AS "discountType", "discountValue"
    `);

    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      code: row.code,
      discountType: row.discountType as PromoDiscountType,
      discountValue: row.discountValue,
    };
  }

  async releaseRedemption(
    tx: TransactionContext,
    promoCodeId: string,
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PromoCode"
      SET "redemptionsCount" = GREATEST(0, "redemptionsCount" - 1),
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${promoCodeId}::uuid
    `);
  }
}
