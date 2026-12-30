import { createHmac } from 'node:crypto';
import { sha256 } from '../../shared/utils/crypto.util';

/** SHA-256 hex digest of an opaque session token (64 chars). */
export function sha256Hex(value: string): string {
  return sha256(value);
}

/**
 * Hash for short-lived AuthToken secrets (email verification / password reset).
 * With AUTH_TOKEN_SECRET configured (>= 32 chars), derives an HMAC-SHA256 peppered
 * digest; otherwise falls back to plain SHA-256 (32 random bytes = 256 bits of
 * entropy, so preimage attacks are infeasible either way).
 */
export function hashAuthToken(value: string, pepper?: string): string {
  return pepper
    ? createHmac('sha256', pepper).update(value, 'utf8').digest('hex')
    : sha256(value);
}
