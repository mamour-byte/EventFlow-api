const PRISMA_CODE_RE = /^P\d{4}$/;
// SQLSTATE is 5 uppercase alphanumeric chars (e.g. 23514, 23502, 40001, 40P01, 22P02).
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

const CHILD_KEYS = [
  'meta',
  'driverAdapterError',
  'cause',
  'originalError',
] as const;

function classifyCode(value: unknown): 'prisma' | 'sqlstate' | null {
  if (typeof value !== 'string') return null;
  // Prisma codes (P2002, P2010...) also match the 5-char alphanumeric SQLSTATE shape,
  // so they MUST be classified as Prisma codes first.
  if (PRISMA_CODE_RE.test(value)) return 'prisma';
  if (SQLSTATE_RE.test(value)) return 'sqlstate';
  return null;
}

/**
 * Extracts the underlying PostgreSQL SQLSTATE or Prisma error code from an error tree.
 *
 * Prisma 7 + @prisma/adapter-pg wraps raw SQL errors as PrismaClientKnownRequestError
 * (code 'P2010', or 'P2002' for unique violations) with the real SQLSTATE stored on
 * meta.driverAdapterError.cause under `originalCode` (sometimes also `code`), while
 * not-null / unique / check causes often omit `code` entirely.
 *
 * Breadth-first traversal over meta / driverAdapterError / cause / originalError
 * (depth <= 8, cycle-safe). Prefers the first SQLSTATE found; falls back to the
 * first Prisma code (P####) encountered.
 */
export function extractSqlOrPrismaCode(
  exception: unknown,
): string | undefined {
  const seen = new Set<object>();
  let fallbackPrismaCode: string | undefined;
  let frontier: unknown[] = [exception];

  for (let depth = 0; depth <= 8 && frontier.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of frontier) {
      if (!node || typeof node !== 'object') continue;
      if (seen.has(node)) continue;
      seen.add(node);

      const rec = node as Record<string, unknown>;
      for (const value of [rec.originalCode, rec.code]) {
        const kind = classifyCode(value);
        if (kind === 'sqlstate') return value as string;
        if (kind === 'prisma') fallbackPrismaCode ??= value as string;
      }

      for (const key of CHILD_KEYS) {
        const child = rec[key];
        if (child && typeof child === 'object' && !seen.has(child)) {
          next.push(child);
        }
      }
    }
    frontier = next;
  }

  return fallbackPrismaCode;
}
