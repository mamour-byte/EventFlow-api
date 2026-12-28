import { Prisma } from '../../generated/prisma/client.js';
import type {
  PrismaService,
  TransactionContext,
} from '../../infrastructure/database/prisma.service';

/**
 * Runs `fn` inside a single database transaction guarded by a transaction-scoped
 * PostgreSQL advisory lock. If another instance already holds the lock, `fn` is not run.
 *
 * Uses pg_try_advisory_xact_lock (NEVER session-level pg_try_advisory_lock) so locks
 * are always released on COMMIT/ROLLBACK and never leak into a pooled connection.
 *
 * Only run database work inside `fn` — never external HTTP calls.
 */
export async function withAdvisoryXactLock<T>(
  prisma: PrismaService,
  lockKey: string,
  fn: (tx: TransactionContext) => Promise<T>,
): Promise<{ locked: true; result: T } | { locked: false }> {
  return prisma.withTransaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ locked: boolean }>>(Prisma.sql`
      SELECT pg_try_advisory_xact_lock(
        ('x' || substr(md5(${lockKey}::text), 1, 16))::bit(64)::bigint
      ) AS locked
    `);
    if (!rows[0]?.locked) {
      return { locked: false } as const;
    }
    const result = await fn(tx);
    return { locked: true, result } as const;
  });
}
