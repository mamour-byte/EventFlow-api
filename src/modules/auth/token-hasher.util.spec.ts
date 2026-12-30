import { createHmac } from 'node:crypto';
import { sha256 } from '../../shared/utils/crypto.util';
import { hashAuthToken, sha256Hex } from './token-hasher.util';

describe('token-hasher.util', () => {
  it('computes deterministic SHA-256 hex digests without storing clear tokens', () => {
    const token = 'a-simple-opaque-token';
    expect(sha256Hex(token)).toBe(sha256(token));
    expect(sha256Hex(token)).toHaveLength(64);
    expect(sha256Hex(token)).not.toContain(token);
  });

  it('uses plain SHA-256 when no pepper is configured', () => {
    expect(hashAuthToken('secret-token')).toBe(sha256('secret-token'));
  });

  it('derives an HMAC-SHA256 peppered digest when AUTH_TOKEN_SECRET is set', () => {
    const pepper = 'p'.repeat(40);
    const expected = createHmac('sha256', pepper)
      .update('secret-token', 'utf8')
      .digest('hex');
    expect(hashAuthToken('secret-token', pepper)).toBe(expected);
    expect(hashAuthToken('secret-token', pepper)).not.toBe(
      hashAuthToken('secret-token'),
    );
    expect(hashAuthToken('secret-token', pepper)).not.toBe(
      hashAuthToken('another-token', pepper),
    );
  });
});
