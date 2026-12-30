import type { ConfigService } from '@nestjs/config';
import type { Env } from './env.validation';

export const SESSION_COOKIE_NAME = 'eventflow_session';
export const GOOGLE_OAUTH_COOKIE_NAME = 'eventflow_oauth';

export interface GoogleOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface AuthOptions {
  sessionTtlMs: number;
  sessionCookieName: string;
  appPublicUrl: string;
  authTokenSecret?: string;
  orderAccessTokenHeader: string;
  googleOAuth?: GoogleOAuthOptions;
}

export function getAuthOptions(config: ConfigService<Env, true>): AuthOptions {
  const ttlHours =
    config.get('AUTH_SESSION_TTL_HOURS', { infer: true }) ??
    config.get('AUTH_SESSION_TTL_DAYS', { infer: true }) * 24;
  const appPublicUrl =
    config.get('APP_PUBLIC_URL', { infer: true }) ??
    config.get('APP_URL', { infer: true });

  const clientId = config.get('GOOGLE_CLIENT_ID', { infer: true });
  const clientSecret = config.get('GOOGLE_CLIENT_SECRET', { infer: true });
  const redirectUri = config.get('GOOGLE_OAUTH_REDIRECT_URI', { infer: true });

  return {
    sessionTtlMs: ttlHours * 60 * 60 * 1000,
    sessionCookieName: SESSION_COOKIE_NAME,
    appPublicUrl: appPublicUrl.replace(/\/$/, ''),
    authTokenSecret: config.get('AUTH_TOKEN_SECRET', { infer: true }),
    orderAccessTokenHeader: 'x-order-access-token',
    googleOAuth:
      clientId && clientSecret && redirectUri
        ? { clientId, clientSecret, redirectUri }
        : undefined,
  };
}

export function getOAuthStateSecret(config: ConfigService<Env, true>): string {
  return (
    config.get('AUTH_TOKEN_SECRET', { infer: true }) ??
    config.get('ORDER_ACCESS_TOKEN_SECRET', { infer: true }) ??
    config.get('BICTORY_WEBHOOK_SECRET', { infer: true })
  );
}
