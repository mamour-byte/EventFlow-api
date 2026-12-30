import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { Env } from '../../config/env.validation';
import type { PrismaService } from '../../infrastructure/database/prisma.service';
import { CsrfForbiddenException } from './auth.exceptions';
import { AuthSessionService } from './session.service';

function makeService(nodeEnv: Env['NODE_ENV'] = 'test'): AuthSessionService {
  const values: Record<string, unknown> = {
    NODE_ENV: nodeEnv,
    AUTH_SESSION_TTL_DAYS: 7,
    AUTH_SESSION_TTL_HOURS: undefined,
    APP_PUBLIC_URL: undefined,
    APP_URL: 'http://localhost:3000',
    CORS_ORIGINS: ['http://localhost:3000', 'https://app.eventflow.sn'],
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService<Env, true>;
  return new AuthSessionService({} as PrismaService, config);
}

function req(overrides: Partial<Request> = {}): Request {
  return { method: 'GET', headers: {}, ...overrides } as Request;
}

describe('AuthSessionService', () => {
  it('extracts Bearer tokens with precedence over cookies', () => {
    const service = makeService();
    expect(
      service.extractToken(
        req({
          headers: {
            authorization: 'Bearer token-bearer',
            cookie: 'eventflow_session=token-cookie',
          },
        }),
      ),
    ).toEqual({ token: 'token-bearer', byCookie: false });
  });

  it('extracts URL-encoded cookies and marks them as cookie-authenticated', () => {
    const service = makeService();
    expect(
      service.extractToken(
        req({ headers: { cookie: 'other=1; eventflow_session=abc%2Bdef' } }),
      ),
    ).toEqual({ token: 'abc+def', byCookie: true });
    expect(service.extractToken(req())).toEqual({ byCookie: false });
  });

  it('allows GET cookie requests without Origin/Sec-Fetch-Site', () => {
    expect(() => makeService().assertCookieCsrf(req({ method: 'GET' }))).not.toThrow();
  });

  it('enforces trusted Origin on mutating cookie requests', () => {
    const service = makeService();
    expect(() =>
      service.assertCookieCsrf(
        req({
          method: 'POST',
          headers: { origin: 'https://app.eventflow.sn/path' },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      service.assertCookieCsrf(
        req({
          method: 'PATCH',
          headers: { origin: 'https://evil.example' },
        }),
      ),
    ).toThrow(CsrfForbiddenException);
  });

  it('accepts same-origin/none Sec-Fetch-Site when Origin is absent, rejects cross-site', () => {
    const service = makeService();
    expect(() =>
      service.assertCookieCsrf(
        req({ method: 'DELETE', headers: { 'sec-fetch-site': 'same-origin' } }),
      ),
    ).not.toThrow();
    expect(() =>
      service.assertCookieCsrf(
        req({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }),
      ),
    ).toThrow(CsrfForbiddenException);
    expect(() => service.assertCookieCsrf(req({ method: 'POST' }))).toThrow(
      CsrfForbiddenException,
    );
  });

  it('sets an HttpOnly SameSite=Lax cookie with Secure in production', () => {
    const prod = makeService('production');
    const cookieCalls: Array<[string, string, Record<string, unknown>]> = [];
    const res = {
      cookie: (...args: [string, string, Record<string, unknown>]) =>
        cookieCalls.push(args),
    } as unknown as Response;

    prod.setCookie(res, 'opaque-token');
    expect(cookieCalls[0]?.[0]).toBe('eventflow_session');
    expect(cookieCalls[0]?.[1]).toBe('opaque-token');
    expect(cookieCalls[0]?.[2]).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: true,
    });
  });
});
