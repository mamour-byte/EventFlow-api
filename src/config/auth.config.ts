import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export interface AuthOptions {
  sessionTtlHours: number;
  orderAccessTokenHeader: string;
}

export function getAuthOptions(config: ConfigService<Env, true>): AuthOptions {
  return {
    sessionTtlHours: config.get('AUTH_SESSION_TTL_HOURS', { infer: true }),
    orderAccessTokenHeader: 'x-order-access-token',
  };
}
