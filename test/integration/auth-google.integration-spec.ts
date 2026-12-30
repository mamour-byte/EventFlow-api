import type { NestExpressApplication } from '@nestjs/platform-express';
import { PasswordHasher } from '@nestjs/authentication';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { UserStatus } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { resetDatabase } from './helpers';

function makeIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.signature`;
}

function cookieFrom(res: request.Response, name: string): string {
  const setCookie = res.headers['set-cookie'];
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = values.find((value) => value.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} absent`);
  return found.split(';')[0];
}

describe('Phase 1b — Google OAuth', () => {
  let app: NestExpressApplication;
  let server: any;
  let prisma: PrismaService;

  const originalFetch = global.fetch;
  const originalEnv = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: process.env.GOOGLE_OAUTH_REDIRECT_URI,
  };

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://localhost:3000/api/v1/auth/google/callback';

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PasswordHasher)
      .useValue(new PasswordHasher({ logN: 10 }))
      .compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>({
      rawBody: true,
      logger: false,
    });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await app.close();
    if (originalEnv.GOOGLE_CLIENT_ID === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = originalEnv.GOOGLE_CLIENT_ID;
    if (originalEnv.GOOGLE_CLIENT_SECRET === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = originalEnv.GOOGLE_CLIENT_SECRET;
    if (originalEnv.GOOGLE_OAUTH_REDIRECT_URI === undefined) delete process.env.GOOGLE_OAUTH_REDIRECT_URI;
    else process.env.GOOGLE_OAUTH_REDIRECT_URI = originalEnv.GOOGLE_OAUTH_REDIRECT_URI;
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    global.fetch = originalFetch;
  });

  function mockGoogleToken(claims: Record<string, unknown>) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id_token: makeIdToken(claims), access_token: 'ga' }),
    } as any);
  }

  it('redirige vers Google avec state/nonce/pkce et pose le cookie oauth', async () => {
    const res = await request(server)
      .get('/api/v1/auth/google?redirectTo=%2Fmes-commandes')
      .expect(302);

    const location = new URL(res.headers.location);
    expect(location.origin).toBe('https://accounts.google.com');
    expect(location.searchParams.get('client_id')).toBe('google-client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/v1/auth/google/callback',
    );
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('scope')).toContain('openid');
    expect(location.searchParams.get('state')).toBeTruthy();
    expect(location.searchParams.get('nonce')).toBeTruthy();
    expect(location.searchParams.get('code_challenge')).toBeTruthy();
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');

    const oauthCookie = cookieFrom(res, 'eventflow_oauth');
    expect(oauthCookie).toContain('eventflow_oauth=');
  });

  it('callback crée le compte + session puis échange le code en une seule fois', async () => {
    const start = await request(server).get('/api/v1/auth/google').expect(302);
    const state = new URL(start.headers.location).searchParams.get('state')!;
    const oauthCookie = cookieFrom(start, 'eventflow_oauth');

    // Extract nonce from signed cookie payload (body.signature)
    const body = oauthCookie.split('=')[1].split('.')[0];
    const payload = JSON.parse(Buffer.from(decodeURIComponent(body), 'base64url').toString('utf8'));

    mockGoogleToken({
      iss: 'https://accounts.google.com',
      aud: 'google-client-id',
      sub: 'google-sub-1',
      email: 'awa@example.sn',
      email_verified: true,
      nonce: payload.nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
      given_name: 'Awa',
      family_name: 'Diop',
      picture: 'https://example.com/a.png',
    });

    const callback = await request(server)
      .get(`/api/v1/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', oauthCookie)
      .expect(302);

    const redirect = new URL(callback.headers.location);
    expect(redirect.origin + redirect.pathname).toBe('http://localhost:3000/auth/callback');
    const exchangeCode = redirect.searchParams.get('code');
    expect(exchangeCode).toBeTruthy();
    expect(redirect.searchParams.get('error')).toBeNull();

    const exchanged = await request(server)
      .post('/api/v1/auth/google/exchange')
      .send({ code: exchangeCode })
      .expect(200);

    expect(exchanged.body.tokenType).toBe('Bearer');
    expect(exchanged.body.accessToken).toBeTruthy();
    expect(exchanged.body.user.email).toBe('awa@example.sn');
    expect(exchanged.body.user.emailVerifiedAt).toBeTruthy();
    expect(JSON.stringify(exchanged.body)).not.toContain('passwordHash');

    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'awa@example.sn' } });
    expect(user.status).toBe(UserStatus.ACTIVE);
    expect(user.passwordHash).toBeNull();
    const account = await prisma.authAccount.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: 'GOOGLE', providerAccountId: 'google-sub-1' } as any },
    });
    expect(account.userId).toBe(user.id);

    // One-time exchange code
    await request(server)
      .post('/api/v1/auth/google/exchange')
      .send({ code: exchangeCode })
      .expect(401);

    // Session works
    await request(server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${exchanged.body.accessToken}`)
      .expect(200);
  });

  it('refuse le replay / state invalide et ne crée pas de session', async () => {
    const start = await request(server).get('/api/v1/auth/google').expect(302);
    const oauthCookie = cookieFrom(start, 'eventflow_oauth');

    const res = await request(server)
      .get('/api/v1/auth/google/callback?code=x&state=wrong')
      .set('Cookie', oauthCookie)
      .expect(302);

    const redirect = new URL(res.headers.location);
    expect(redirect.searchParams.get('error')).toBe('INVALID_OR_EXPIRED_TOKEN');
    expect(await prisma.authSession.count()).toBe(0);
    expect(await prisma.user.count()).toBe(0);
  });

  it('lie un compte existant uniquement quand Google vérifie l’email, et refuse sinon', async () => {
    const existing = await prisma.user.create({
      data: {
        email: 'existing@example.sn',
        passwordHash: 'scrypt$hash',
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });

    // Unverified google email => no link
    const start1 = await request(server).get('/api/v1/auth/google').expect(302);
    const state1 = new URL(start1.headers.location).searchParams.get('state')!;
    const cookie1 = cookieFrom(start1, 'eventflow_oauth');
    const payload1 = JSON.parse(Buffer.from(decodeURIComponent(cookie1.split('=')[1].split('.')[0]), 'base64url').toString('utf8'));
    mockGoogleToken({
      iss: 'https://accounts.google.com',
      aud: 'google-client-id',
      sub: 'google-sub-unverified',
      email: 'existing@example.sn',
      email_verified: false,
      nonce: payload1.nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const bad = await request(server)
      .get(`/api/v1/auth/google/callback?code=c&state=${encodeURIComponent(state1)}`)
      .set('Cookie', cookie1)
      .expect(302);
    expect(new URL(bad.headers.location).searchParams.get('error')).toBe('EMAIL_ALREADY_IN_USE_UNVERIFIED');
    expect(await prisma.authAccount.count()).toBe(0);

    // Verified google email => link to same user
    const start2 = await request(server).get('/api/v1/auth/google').expect(302);
    const state2 = new URL(start2.headers.location).searchParams.get('state')!;
    const cookie2 = cookieFrom(start2, 'eventflow_oauth');
    const payload2 = JSON.parse(Buffer.from(decodeURIComponent(cookie2.split('=')[1].split('.')[0]), 'base64url').toString('utf8'));
    mockGoogleToken({
      iss: 'https://accounts.google.com',
      aud: 'google-client-id',
      sub: 'google-sub-verified',
      email: 'existing@example.sn',
      email_verified: true,
      nonce: payload2.nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
      given_name: 'Awa',
    });
    const ok = await request(server)
      .get(`/api/v1/auth/google/callback?code=c&state=${encodeURIComponent(state2)}`)
      .set('Cookie', cookie2)
      .expect(302);
    const code = new URL(ok.headers.location).searchParams.get('code')!;
    const exchanged = await request(server).post('/api/v1/auth/google/exchange').send({ code }).expect(200);
    expect(exchanged.body.user.id).toBe(existing.id);

    const accounts = await prisma.authAccount.findMany({ where: { userId: existing.id } });
    expect(accounts).toHaveLength(1);
    expect(accounts[0].providerAccountId).toBe('google-sub-verified');
  });
});
