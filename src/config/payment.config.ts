import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export interface PaymentOptions {
  driver: Env['PAYMENT_DRIVER'];
  bictoryBaseUrl: string;
  bictoryApiKey: string;
  bictoryWebhookSecret: string;
}

export function getPaymentOptions(
  config: ConfigService<Env, true>,
): PaymentOptions {
  return {
    driver: config.get('PAYMENT_DRIVER', { infer: true }),
    bictoryBaseUrl: config
      .get('BICTORY_BASE_URL', { infer: true })
      .replace(/\/$/, ''),
    bictoryApiKey: config.get('BICTORY_API_KEY', { infer: true }),
    bictoryWebhookSecret: config.get('BICTORY_WEBHOOK_SECRET', { infer: true }),
  };
}
