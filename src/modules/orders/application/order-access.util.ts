export interface OrderAccessUser {
  id: string;
  email: string;
  emailVerifiedAt: Date | null;
}

export interface OrderAccessRow {
  userId: string | null;
  buyerEmail: string;
  accessTokenHash: string | null;
}

/**
 * §4.4 double access mode: the guest capability token always works (existing
 * guest flow unchanged), and the authenticated owner gets access through their
 * session (by Order.userId, or by verified email matching the buyer email for
 * orders placed before the account existed / as a guest with the same address).
 */
export function canAccessOrder(
  row: OrderAccessRow,
  accessToken: string | undefined,
  user: OrderAccessUser | null | undefined,
  verifyToken: (
    providedToken: string | undefined | null,
    expectedHash: string | null | undefined,
  ) => boolean,
): boolean {
  if (verifyToken(accessToken, row.accessTokenHash)) return true;
  if (!user) return false;
  if (row.userId !== null && row.userId === user.id) return true;
  return (
    user.emailVerifiedAt !== null &&
    row.buyerEmail.trim().toLowerCase() === user.email.trim().toLowerCase()
  );
}
