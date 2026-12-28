import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../../config/env.validation';
import {
  safeEqualHash,
  sha256,
} from '../../../../shared/utils/crypto.util';

/**
 * Deterministic HMAC-derived capability tokens for guest orders.
 * - Only sha256(token) is stored in Order.accessTokenHash.
 * - Determinism by (secret, orderId) lets an idempotent replay (same Idempotency-Key + email)
 *   return the exact same access token without ever persisting it in clear text.
 * - Verification uses SHA-256 digests + timingSafeEqual.
 */
@Injectable()
export class OrderAccessTokenService {
  private readonly hmacKey: string;

  constructor(config: ConfigService<Env, true>) {
    const dedicated = config.get('ORDER_ACCESS_TOKEN_SECRET', { infer: true });
    this.hmacKey =
      dedicated ?? config.get('BICTORY_WEBHOOK_SECRET', { infer: true });
  }

  derive(orderId: string): string {
    return createHmac('sha256', this.hmacKey)
      .update(`eventflow:order-access:v1:${orderId}`)
      .digest('base64url');
  }

  hash(token: string): string {
    return sha256(token);
  }

  verify(
    providedToken: string | undefined | null,
    expectedHash: string | null | undefined,
  ): boolean {
    if (!providedToken || !expectedHash) return false;
    return safeEqualHash(this.hash(providedToken), expectedHash);
  }
}
