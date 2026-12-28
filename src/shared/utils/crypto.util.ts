import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

/**
 * Constant-time string comparison via SHA-256 digests (avoids length leakage).
 */
export function safeEqualSecret(received: string, expected: string): boolean {
  if (typeof received !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = createHash('sha256').update(received, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function safeEqualHash(receivedHash: string, expectedHash: string): boolean {
  return safeEqualSecret(receivedHash, expectedHash);
}

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomCrockford(length: number): string {
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += CROCKFORD_ALPHABET[bytes[i] % 32];
  }
  return result;
}
