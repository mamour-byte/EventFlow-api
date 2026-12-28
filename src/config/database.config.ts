import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export interface DatabaseOptions {
  url: string;
}

export function getDatabaseOptions(
  config: ConfigService<Env, true>,
): DatabaseOptions {
  return { url: config.get('DATABASE_URL', { infer: true }) };
}
