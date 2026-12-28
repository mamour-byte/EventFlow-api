import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export interface RedisOptions {
  url: string;
}

export function getRedisOptions(config: ConfigService<Env, true>): RedisOptions {
  return { url: config.get('REDIS_URL', { infer: true }) };
}
