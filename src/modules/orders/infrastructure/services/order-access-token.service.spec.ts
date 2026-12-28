import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../../config/env.validation';
import { sha256 } from '../../../../shared/utils/crypto.util';
import { OrderAccessTokenService } from './order-access-token.service';

function makeConfig(dedicated?: string): ConfigService<Env, true> {
  return {
    get: (key: string) =>
      key === 'ORDER_ACCESS_TOKEN_SECRET'
        ? dedicated
        : 'webhook-secret-0123456789abcdef0123456789abcdef',
  } as unknown as ConfigService<Env, true>;
}

describe('OrderAccessTokenService', () => {
  it('dérive un token déterministe par (secret, orderId) et vérifie via sha256 uniquement', () => {
    const svc = new OrderAccessTokenService(makeConfig('a'.repeat(48)));
    const orderId = '11111111-1111-4111-8111-111111111111';
    const token = svc.derive(orderId);

    expect(token).toBe(svc.derive(orderId));
    expect(svc.derive('22222222-2222-4222-8222-222222222222')).not.toBe(token);

    const hash = svc.hash(token);
    expect(hash).toBe(sha256(token));
    expect(hash).not.toBe(token);

    expect(svc.verify(token, hash)).toBe(true);
    expect(svc.verify(token + 'x', hash)).toBe(false);
    expect(svc.verify(undefined, hash)).toBe(false);
    expect(svc.verify(null, hash)).toBe(false);
    expect(svc.verify(token, null)).toBe(false);
    expect(svc.verify(token, undefined)).toBe(false);
  });

  it('utilise ORDER_ACCESS_TOKEN_SECRET s’il est défini, sinon le fallback BICTORY_WEBHOOK_SECRET', () => {
    const dedicated = new OrderAccessTokenService(makeConfig('b'.repeat(48)));
    const fallback = new OrderAccessTokenService(makeConfig(undefined));
    const orderId = '11111111-1111-4111-8111-111111111111';
    expect(dedicated.derive(orderId)).not.toBe(fallback.derive(orderId));
  });
});
