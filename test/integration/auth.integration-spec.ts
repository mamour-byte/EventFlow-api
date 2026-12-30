import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { getAppOptions } from '../../src/config/app.config';
import { UserStatus } from '../../src/generated/prisma/client.js';
import type { TestAppContext } from './helpers';
import {
  bootstrapTestApp,
  createEventFixture,
  postOrder,
  resetDatabase,
} from './helpers';

const PASSWORD = 'MotDePasse-2026!';
const NEW_PASSWORD = 'NouveauMotDePasse-2026!';

async function readLatestAuthToken(
  storageDir: string,
  route: 'verify-email' | 'reset-password',
): Promise<string> {
  const emailDir = path.join(storageDir, 'emails');
  let entries: string[];
  try {
    entries = await fs.readdir(emailDir);
  } catch {
    throw new Error(`Aucun email généré dans ${emailDir}`);
  }
  const htmlFiles = entries
    .filter((name) => name.endsWith('.html'))
    .map((name) => path.join(emailDir, name));
  const contents = await Promise.all(
    htmlFiles.map(async (file) => ({
      file,
      html: await fs.readFile(file, 'utf8'),
    })),
  );
  // Most recent first (stamp in filename).
  contents.sort((a, b) => b.file.localeCompare(a.file));
  for (const { html, file } of contents) {
    const match = new RegExp(`${route}\\?token=([A-Za-z0-9_-]+)`).exec(html);
    if (match) {
      expect(file.endsWith('.html')).toBe(true);
      return match[1];
    }
  }
  throw new Error(`Aucun lien ${route} trouvé dans les emails`);
}

async function readLatestEmlContains(
  storageDir: string,
  route: 'verify-email' | 'reset-password',
): Promise<void> {
  const emailDir = path.join(storageDir, 'emails');
  const emls = (await fs.readdir(emailDir))
    .filter((name) => name.endsWith('.eml'))
    .sort((a, b) => b.localeCompare(a));
  for (const name of emls) {
    const eml = await fs.readFile(path.join(emailDir, name), 'utf8');
    for (const part of eml.split('\r\n\r\n')) {
      const base64 = part.replace(/\r\n/g, '');
      if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) continue;
      const html = Buffer.from(base64, 'base64').toString('utf8');
      if (html.includes(`${route}?token=`)) return;
    }
  }
  throw new Error(`Aucun .eml contenant ${route}`);
}

function cookieFrom(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!first) throw new Error('Cookie de session absent');
  return first.split(';')[0];
}

async function registerAndActivate(
  ctx: TestAppContext,
  email: string,
): Promise<{ id: string; email: string; accessToken: string; cookie: string }> {
  const register = await request(ctx.server)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, firstName: 'Awa', lastName: 'Diop' })
    .expect(202);
  expect(register.body.message).toBeTruthy();

  const token = await readLatestAuthToken(ctx.storageDir, 'verify-email');
  await request(ctx.server)
    .post('/api/v1/auth/verify-email')
    .send({ token })
    .expect(200);

  const login = await request(ctx.server)
    .post('/api/v1/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  expect(login.body.tokenType).toBe('Bearer');
  expect(login.body.accessToken).toBeTruthy();
  expect(login.body.user.email).toBe(email.toLowerCase());
  expect(JSON.stringify(login.body)).not.toContain('passwordHash');

  const user = await ctx.prisma.user.findUniqueOrThrow({
    where: { email: email.toLowerCase() },
  });
  expect(user.emailVerifiedAt).not.toBeNull();
  expect(user.passwordHash).toContain('scrypt');

  return {
    id: user.id,
    email: user.email,
    accessToken: login.body.accessToken as string,
    cookie: cookieFrom(login),
  };
}

describe('Phase 1 — authentification email/mot de passe, sessions et rattachement commandes', () => {
  let ctx: TestAppContext;
  let allowedOrigin: string;

  beforeAll(async () => {
    ctx = await bootstrapTestApp();
    allowedOrigin = getAppOptions(ctx.app.get(ConfigService)).corsOrigins[0];
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    const emailDir = path.join(ctx.storageDir, 'emails');
    await fs.rm(emailDir, { recursive: true, force: true });
    await fs.mkdir(emailDir, { recursive: true });
  });

  it('register est anti-énumération (202 identique), écrit .html + .eml, et verify-email est atomique sous 2 appels parallèles', async () => {
    const email = 'awa@example.sn';
    const first = await request(ctx.server)
      .post('/api/v1/auth/register')
      .send({ email, password: PASSWORD })
      .expect(202);

    const token = await readLatestAuthToken(ctx.storageDir, 'verify-email');
    await readLatestEmlContains(ctx.storageDir, 'verify-email');

    // Only hashes are persisted, never the clear secret.
    const raw = await ctx.prisma.authToken.findFirstOrThrow({
      where: { purpose: 'EMAIL_VERIFICATION' },
    });
    expect(raw.tokenHash).toHaveLength(64);
    expect(raw.tokenHash).not.toBe(token);
    expect(token).toHaveLength(43);

    const duplicate = await request(ctx.server)
      .post('/api/v1/auth/register')
      .send({ email: 'AWA@Example.SN', password: NEW_PASSWORD })
      .expect(202);
    expect(duplicate.body).toEqual(first.body);

    const [a, b] = await Promise.all([
      request(ctx.server)
        .post('/api/v1/auth/verify-email')
        .send({ token }),
      request(ctx.server)
        .post('/api/v1/auth/verify-email')
        .send({ token }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 400]);
    const failed = a.status === 400 ? a : b;
    expect(failed.body.code).toBe('INVALID_OR_EXPIRED_TOKEN');

    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.status).toBe(UserStatus.ACTIVE);
    expect(user.emailVerifiedAt).not.toBeNull();
  });

  it('login ne révèle pas les comptes inconnus, bloque non vérifiés et suspendus, et applique la suspension immédiatement', async () => {
    const user = await registerAndActivate(ctx, 'amadou@example.sn');

    const unknown = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: 'inconnu@example.sn', password: 'wrong-password-1' })
      .expect(401);
    const badPassword = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'wrong-password-1' })
      .expect(401);
    expect(unknown.body.code).toBe('INVALID_CREDENTIALS');
    expect(badPassword.body.code).toBe(unknown.body.code);
    expect(badPassword.body.message).toBe(unknown.body.message);

    await ctx.prisma.user.update({
      where: { id: user.id },
      data: { status: UserStatus.SUSPENDED },
    });
    const suspended = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(403);
    expect(suspended.body.code).toBe('ACCOUNT_SUSPENDED');

    // Existing session must be rejected on the very next request (no JWT window).
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(401);
  });

  it('login bloque un compte en attente de vérification', async () => {
    await request(ctx.server)
      .post('/api/v1/auth/register')
      .send({ email: 'pending@example.sn', password: PASSWORD })
      .expect(202);

    const res = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: 'pending@example.sn', password: PASSWORD })
      .expect(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('refresh 10× parallèles du même token : exactement 1 succès et 9 refus 401', async () => {
    const user = await registerAndActivate(ctx, 'rotation@example.sn');

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(ctx.server)
          .post('/api/v1/auth/refresh')
          .set('Authorization', `Bearer ${user.accessToken}`)
          .send({}),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(9);

    const rotated = results.find((r) => r.status === 200)!;
    expect(rotated.body.accessToken).not.toBe(user.accessToken);

    // Old token is revoked, new token works.
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(401);
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${rotated.body.accessToken}`)
      .expect(200);
  });

  it('forgot-password est anti-énumération et reset-password révoque toutes les sessions', async () => {
    const user = await registerAndActivate(ctx, 'reset@example.sn');
    const secondLogin = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const secondToken = secondLogin.body.accessToken as string;

    const missing = await request(ctx.server)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'inconnu@example.sn' })
      .expect(202);
    const existing = await request(ctx.server)
      .post('/api/v1/auth/forgot-password')
      .send({ email: user.email })
      .expect(202);
    expect(existing.body).toEqual(missing.body);

    const resetToken = await readLatestAuthToken(
      ctx.storageDir,
      'reset-password',
    );
    await readLatestEmlContains(ctx.storageDir, 'reset-password');

    const stored = await ctx.prisma.authToken.findFirstOrThrow({
      where: { purpose: 'PASSWORD_RESET' },
    });
    expect(stored.tokenHash).toHaveLength(64);
    expect(stored.tokenHash).not.toBe(resetToken);

    await request(ctx.server)
      .post('/api/v1/auth/reset-password')
      .send({ token: resetToken, newPassword: NEW_PASSWORD })
      .expect(200);

    // Replay fails.
    await request(ctx.server)
      .post('/api/v1/auth/reset-password')
      .send({ token: resetToken, newPassword: NEW_PASSWORD })
      .expect(400);

    // Every previous session is revoked.
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(401);
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(401);

    await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);
    const relogin = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: NEW_PASSWORD })
      .expect(200);
    expect(relogin.body.accessToken).toBeTruthy();
  });

  it('protected routes + CSRF cookie policy + profil et changement de mot de passe', async () => {
    await request(ctx.server).get('/api/v1/auth/me').expect(401);
    await request(ctx.server).get('/api/v1/me/orders').expect(401);

    const user = await registerAndActivate(ctx, 'profile@example.sn');
    const me = await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);
    expect(me.body.email).toBe(user.email);
    expect(JSON.stringify(me.body)).not.toContain('passwordHash');

    const patched = await request(ctx.server)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ firstName: 'Fatou' })
      .expect(200);
    expect(patched.body.firstName).toBe('Fatou');

    // Cookie-authenticated mutation without trusted Origin is rejected.
    const csrf = await request(ctx.server)
      .post('/api/v1/auth/refresh')
      .set('Cookie', user.cookie)
      .send({})
      .expect(403);
    expect(csrf.body.code).toBe('CSRF_FORBIDDEN');

    const crossSite = await request(ctx.server)
      .post('/api/v1/auth/refresh')
      .set('Cookie', user.cookie)
      .set('Origin', 'https://evil.example')
      .send({})
      .expect(403);
    expect(crossSite.body.code).toBe('CSRF_FORBIDDEN');

    // Trusted Origin accepts the cookie mutation and rotates the session.
    const ok = await request(ctx.server)
      .post('/api/v1/auth/refresh')
      .set('Cookie', user.cookie)
      .set('Origin', allowedOrigin)
      .send({})
      .expect(200);
    const freshToken = ok.body.accessToken as string;
    const freshCookie = cookieFrom(ok);

    // Change password keeps current session, revokes all other sessions.
    const other = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const otherToken = other.body.accessToken as string;

    await request(ctx.server)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${freshToken}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(200);

    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(401);

    // Logout revokes the presented session and clears the cookie (idempotent).
    await request(ctx.server)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(204);
    await request(ctx.server)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(401);

    const cookieLogout = await request(ctx.server)
      .post('/api/v1/auth/logout')
      .set('Cookie', freshCookie)
      .set('Origin', allowedOrigin)
      .expect(204);
    expect(cookieLogout.headers['set-cookie']).toBeDefined();
  });

  it('commandes : rattachement userId, double accès session/token invité, /me/orders, et non-régression invité', async () => {
    const user = await registerAndActivate(ctx, 'buyer@example.sn');
    const fixture = await createEventFixture(ctx.prisma, {
      standardStock: 10,
      standardPrice: 0,
    });

    // Authenticated checkout attaches userId from the session only.
    const created = await request(ctx.server)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        eventId: fixture.eventId,
        items: [{ ticketTypeId: fixture.standardTicketTypeId, quantity: 1 }],
        buyerName: 'Awa Diop',
        buyerEmail: user.email,
        method: 'WAVE',
      })
      .expect(201);
    const reference = created.body.reference as string;
    const guestToken = created.body.accessToken as string;
    expect(guestToken).toBeTruthy();

    const row = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference },
    });
    expect(row.userId).toBe(user.id);
    expect(row.accessTokenHash).toBeTruthy();
    expect(row.accessTokenHash).not.toBe(guestToken);

    // Owner can read without any x-order-access-token.
    const bySession = await request(ctx.server)
      .get(`/api/v1/orders/${reference}`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);
    expect(bySession.body.reference).toBe(reference);
    expect(JSON.stringify(bySession.body)).not.toContain('accessTokenHash');

    // Guest token still works (same route, no Authorization).
    await request(ctx.server)
      .get(`/api/v1/orders/${reference}`)
      .set('x-order-access-token', guestToken)
      .expect(200);

    // Anonymous / unrelated user is still denied.
    await request(ctx.server).get(`/api/v1/orders/${reference}`).expect(401);

    // /me/orders paginated, strict presenter.
    const mine = await request(ctx.server)
      .get('/api/v1/me/orders?page=1&limit=10')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);
    expect(mine.body.total).toBe(1);
    expect(mine.body.items[0].reference).toBe(reference);
    expect(JSON.stringify(mine.body)).not.toContain('accessTokenHash');
    expect(JSON.stringify(mine.body)).not.toContain('passwordHash');

    // Ticket PDF through the session (zero-amount order is paid + ticket issued).
    const publicCode = bySession.body.tickets[0].publicCode as string;
    const pdf = await request(ctx.server)
      .get(`/api/v1/orders/${reference}/tickets/${publicCode}/pdf`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');

    // Guest flow without any Authorization header (full non-regression).
    const guest = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      buyerEmail: 'invite@example.sn',
    }).expect(201);
    const guestReference = guest.body.reference as string;
    const guestOrderToken = guest.body.accessToken as string;
    const guestRow = await ctx.prisma.order.findUniqueOrThrow({
      where: { reference: guestReference },
    });
    expect(guestRow.userId).toBeNull();
    await request(ctx.server)
      .get(`/api/v1/orders/${guestReference}`)
      .set('x-order-access-token', guestOrderToken)
      .expect(200);
    const guestPdf = await request(ctx.server)
      .get(
        `/api/v1/orders/${guestReference}/tickets/${guest.body.tickets[0].publicCode}/pdf`,
      )
      .set('x-order-access-token', guestOrderToken)
      .expect(200);
    expect(guestPdf.headers['content-type']).toContain('application/pdf');

    // Authenticated owner can initiate payment and cancel a pending order via session.
    const paidFixture = await createEventFixture(ctx.prisma, {
      standardStock: 5,
      standardPrice: 10_000,
    });
    const pending = await request(ctx.server)
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        eventId: paidFixture.eventId,
        items: [{ ticketTypeId: paidFixture.standardTicketTypeId, quantity: 1 }],
        buyerName: 'Awa Diop',
        buyerEmail: user.email,
        method: 'WAVE',
      })
      .expect(201);
    const pendingRef = pending.body.reference as string;
    await request(ctx.server)
      .post(`/api/v1/orders/${pendingRef}/payments`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ method: 'WAVE' })
      .expect(200);
    const cancelled = await request(ctx.server)
      .post(`/api/v1/orders/${pendingRef}/cancel`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
  });

  it('une commande invité avec la même email n’est accessible par session qu’après vérification de l’email', async () => {
    const email = 'same-email@example.sn';
    const fixture = await createEventFixture(ctx.prisma, { standardStock: 5 });

    const guest = await postOrder(ctx.server, {
      eventId: fixture.eventId,
      ticketTypeId: fixture.standardTicketTypeId,
      buyerEmail: email,
    }).expect(201);
    const reference = guest.body.reference as string;

    await request(ctx.server)
      .post('/api/v1/auth/register')
      .send({ email, password: PASSWORD })
      .expect(202);
    const pendingLogin = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(403);
    expect(pendingLogin.body.code).toBe('EMAIL_NOT_VERIFIED');

    const token = await readLatestAuthToken(ctx.storageDir, 'verify-email');
    await request(ctx.server)
      .post('/api/v1/auth/verify-email')
      .send({ token })
      .expect(200);
    const login = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    await request(ctx.server)
      .get(`/api/v1/orders/${reference}`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .expect(200);
  });
});
