import { canAccessOrder, type OrderAccessRow } from './order-access.util';

const row: OrderAccessRow = {
  userId: 'user-1',
  buyerEmail: 'Client@Example.SN',
  accessTokenHash: 'expected-hash',
};

const verify = (token: string | undefined | null, hash: string | null | undefined) =>
  Boolean(token && hash && token === 'guest-token' && hash === 'expected-hash');

describe('canAccessOrder (§4.4 double access mode)', () => {
  it('grants guest access when the capability token verifies', () => {
    expect(canAccessOrder(row, 'guest-token', null, verify)).toBe(true);
    expect(canAccessOrder(row, 'guest-token', undefined, verify)).toBe(true);
  });

  it('grants owner access via session userId without a token', () => {
    expect(
      canAccessOrder(
        row,
        undefined,
        { id: 'user-1', email: 'other@example.sn', emailVerifiedAt: null },
        verify,
      ),
    ).toBe(true);
  });

  it('grants verified-email access for guest orders placed with the same address', () => {
    expect(
      canAccessOrder(
        { ...row, userId: null },
        undefined,
        {
          id: 'user-2',
          email: 'client@example.sn',
          emailVerifiedAt: new Date(),
        },
        verify,
      ),
    ).toBe(true);
  });

  it('denies email matching when the account email is not verified', () => {
    expect(
      canAccessOrder(
        { ...row, userId: null },
        undefined,
        { id: 'user-2', email: 'client@example.sn', emailVerifiedAt: null },
        verify,
      ),
    ).toBe(false);
  });

  it('denies unrelated users and invalid tokens', () => {
    expect(
      canAccessOrder(
        row,
        'wrong-token',
        { id: 'user-3', email: 'other@example.sn', emailVerifiedAt: new Date() },
        verify,
      ),
    ).toBe(false);
    expect(canAccessOrder(row, undefined, null, verify)).toBe(false);
  });
});
