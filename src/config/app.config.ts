import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export interface AppOptions {
  nodeEnv: Env['NODE_ENV'];
  isProduction: boolean;
  isTest: boolean;
  port: number;
  appUrl: string;
  corsOrigins: string[];
  trustProxy: number;
  orderExpirationMinutes: number;
  swaggerEnabled: boolean;
  throttle: {
    enabled: boolean;
    limit: number;
    ttlMs: number;
  };
}

export function getAppOptions(config: ConfigService<Env, true>): AppOptions {
  const nodeEnv = config.get('NODE_ENV', { infer: true });
  return {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    isTest: nodeEnv === 'test',
    port: config.get('PORT', { infer: true }),
    appUrl: config.get('APP_URL', { infer: true }).replace(/\/$/, ''),
    corsOrigins: config.get('CORS_ORIGINS', { infer: true }),
    trustProxy: config.get('TRUST_PROXY', { infer: true }),
    orderExpirationMinutes: config.get('ORDER_EXPIRATION_MINUTES', { infer: true }),
    swaggerEnabled: config.get('SWAGGER_ENABLED', { infer: true }),
    throttle: {
      enabled: config.get('THROTTLE_ENABLED', { infer: true }),
      limit: config.get('THROTTLE_LIMIT', { infer: true }),
      ttlMs: config.get('THROTTLE_TTL', { infer: true }),
    },
  };
}
