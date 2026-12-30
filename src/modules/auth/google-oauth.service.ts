import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import {
  AuthProvider,
  UserStatus,
} from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.validation';
import {
  getAuthOptions,
  getOAuthStateSecret,
  GOOGLE_OAUTH_COOKIE_NAME,
} from '../../config/auth.config';
import type { GoogleOAuthOptions } from '../../config/auth.config';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { REDIS_CLIENT } from '../../infrastructure/redis/redis.constants';
import { randomToken, sha256 } from '../../shared/utils/crypto.util';
import {
  AccountSuspendedException,
  EmailAlreadyInUseUnverifiedException,
  GoogleOAuthNotConfiguredException,
  InvalidSessionException,
} from './auth.exceptions';
import type { AuthSessionResponseDto, AuthUserPayload } from './auth.types';
import { toAuthUser, toUserProfile } from './auth.types';
import { AuthSessionService, type SessionMetadata } from './session.service';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const STATE_TTL_MS = 5 * 60 * 1000;
const EXCHANGE_TTL_SECONDS = 60;

interface OAuthStatePayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectTo?: string;
  exp: number;
}

interface GoogleTokenResponse {
  access_token?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface GoogleIdTokenClaims {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  nonce?: string;
  exp?: number;
  given_name?: string;
  family_name?: string;
  name?: string;
  picture?: string;
}

interface GoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  avatarUrl: string | null;
}

export interface GoogleExchangeResult extends AuthSessionResponseDto {
  token: string;
}

@Injectable()
export class GoogleOAuthService {
  private readonly logger = new Logger(GoogleOAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessions: AuthSessionService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  isEnabled(): boolean {
    return Boolean(getAuthOptions(this.config).googleOAuth);
  }

  getCookieName(): string {
    return GOOGLE_OAUTH_COOKIE_NAME;
  }

  buildAuthorizationUrl(redirectTo?: string): { url: string; cookieValue: string } {
    const google = this.requireGoogleOptions();
    const state = randomToken(32);
    const nonce = randomToken(32);
    const codeVerifier = randomToken(32);
    const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());

    const payload: OAuthStatePayload = {
      state,
      nonce,
      codeVerifier,
      redirectTo: sanitizeRedirectTo(redirectTo),
      exp: Date.now() + STATE_TTL_MS,
    };

    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set('client_id', google.clientId);
    url.searchParams.set('redirect_uri', google.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');

    return { url: url.toString(), cookieValue: this.signState(payload) };
  }

  async handleCallback(
    params: { code?: string; state?: string; error?: string },
    cookieValue: string | undefined,
    meta: SessionMetadata,
  ): Promise<{ exchangeCode: string; redirectTo?: string }> {
    if (params.error) {
      throw new InvalidSessionException('Connexion Google refusée ou invalide.');
    }
    if (!params.code || !params.state || !cookieValue) {
      throw new InvalidSessionException('Flux OAuth Google invalide.');
    }

    const statePayload = this.verifyStateCookie(cookieValue);
    if (!safeEqual(statePayload.state, params.state)) {
      throw new InvalidSessionException('État OAuth Google invalide.');
    }
    if (statePayload.exp < Date.now()) {
      throw new InvalidSessionException('Flux OAuth Google expiré.');
    }

    const profile = await this.exchangeCodeAndGetProfile(
      params.code,
      statePayload.codeVerifier,
      statePayload.nonce,
    );
    const session = await this.upsertUserAndCreateSession(profile, meta);
    const exchangeCode = randomToken(32);
    await this.redis.set(
      this.exchangeRedisKey(exchangeCode),
      JSON.stringify({ token: session.token }),
      'EX',
      EXCHANGE_TTL_SECONDS,
    );

    return { exchangeCode, redirectTo: statePayload.redirectTo };
  }

  async exchange(exchangeCode: string): Promise<GoogleExchangeResult | null> {
    const key = this.exchangeRedisKey(exchangeCode);
    // One-time use (GETDEL is atomic).
    const raw = (await this.redis.call('GETDEL', key)) as string | null;
    if (!raw) return null;

    let parsed: { token?: string };
    try {
      parsed = JSON.parse(raw) as { token?: string };
    } catch {
      return null;
    }
    if (!parsed.token) return null;

    const active = await this.sessions.findActiveByToken(parsed.token);
    if (!active) return null;

    return {
      token: parsed.token,
      accessToken: parsed.token,
      tokenType: 'Bearer',
      expiresAt: active.expiresAt.toISOString(),
      user: toUserProfile(active.user),
    };
  }

  private exchangeRedisKey(code: string): string {
    return `auth:google:exchange:${sha256(code)}`;
  }

  private requireGoogleOptions(): GoogleOAuthOptions {
    const options = getAuthOptions(this.config).googleOAuth;
    if (!options) {
      throw new GoogleOAuthNotConfiguredException();
    }
    return options;
  }

  private signState(payload: OAuthStatePayload): string {
    const body = base64url(Buffer.from(JSON.stringify(payload), 'utf8'));
    const sig = createHmac('sha256', getOAuthStateSecret(this.config))
      .update(body)
      .digest('base64url');
    return `${body}.${sig}`;
  }

  private verifyStateCookie(cookieValue: string): OAuthStatePayload {
    const [body, sig] = cookieValue.split('.', 2);
    if (!body || !sig) {
      throw new InvalidSessionException('Flux OAuth Google invalide.');
    }
    const expected = createHmac('sha256', getOAuthStateSecret(this.config))
      .update(body)
      .digest('base64url');
    if (!safeEqual(sig, expected)) {
      throw new InvalidSessionException('Flux OAuth Google invalide.');
    }
    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<OAuthStatePayload>;
      if (
        typeof parsed.state !== 'string' ||
        typeof parsed.nonce !== 'string' ||
        typeof parsed.codeVerifier !== 'string' ||
        typeof parsed.exp !== 'number'
      ) {
        throw new Error('invalid');
      }
      return {
        state: parsed.state,
        nonce: parsed.nonce,
        codeVerifier: parsed.codeVerifier,
        redirectTo: typeof parsed.redirectTo === 'string' ? parsed.redirectTo : undefined,
        exp: parsed.exp,
      };
    } catch {
      throw new InvalidSessionException('Flux OAuth Google invalide.');
    }
  }

  private async exchangeCodeAndGetProfile(
    code: string,
    codeVerifier: string,
    expectedNonce: string,
  ): Promise<GoogleProfile> {
    const google = this.requireGoogleOptions();
    const body = new URLSearchParams({
      code,
      client_id: google.clientId,
      client_secret: google.clientSecret,
      redirect_uri: google.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });

    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await response.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!response.ok || !json.id_token) {
      this.logger.warn(
        `Échec échange code Google OAuth: ${json.error ?? response.status}`,
      );
      throw new InvalidSessionException('Échange OAuth Google refusé.');
    }

    const claims = decodeJwtPayload(json.id_token);
    this.validateClaims(claims, google.clientId, expectedNonce);

    const sub = claims.sub;
    const email = claims.email?.toLowerCase();
    if (!sub || !email) {
      throw new InvalidSessionException('Profil Google incomplet.');
    }
    const emailVerified = claims.email_verified === true || claims.email_verified === 'true';

    return {
      sub,
      email,
      emailVerified,
      firstName: normalizeName(claims.given_name),
      lastName: normalizeName(claims.family_name),
      avatarUrl: typeof claims.picture === 'string' && claims.picture.startsWith('https://')
        ? claims.picture.slice(0, 2048)
        : null,
    };
  }

  private validateClaims(
    claims: GoogleIdTokenClaims,
    clientId: string,
    expectedNonce: string,
  ): void {
    const iss = claims.iss ?? '';
    if (!GOOGLE_ISSUERS.has(iss)) {
      throw new InvalidSessionException('Jeton Google invalide (issuer).');
    }
    const audOk = Array.isArray(claims.aud)
      ? claims.aud.includes(clientId)
      : claims.aud === clientId;
    if (!audOk) {
      throw new InvalidSessionException('Jeton Google invalide (audience).');
    }
    if (!claims.exp || claims.exp * 1000 < Date.now()) {
      throw new InvalidSessionException('Jeton Google expiré.');
    }
    if (!claims.nonce || !safeEqual(claims.nonce, expectedNonce)) {
      throw new InvalidSessionException('Jeton Google invalide (nonce).');
    }
  }

  private async upsertUserAndCreateSession(
    profile: GoogleProfile,
    meta: SessionMetadata,
  ): Promise<{ token: string; expiresAt: Date; user: AuthUserPayload }> {
    const created = await this.prisma.withTransaction(async (tx) => {
      const account = await tx.authAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: AuthProvider.GOOGLE,
            providerAccountId: profile.sub,
          },
        },
        include: { user: true },
      });

      let user = account?.user ?? null;

      if (account && user) {
        if (user.status === UserStatus.SUSPENDED) {
          throw new AccountSuspendedException();
        }
        // Keep provider email in sync, no other side effects.
        await tx.authAccount.update({
          where: { id: account.id },
          data: { providerEmail: profile.email },
        });
      } else {
        const existing = await tx.user.findUnique({ where: { email: profile.email } });
        if (existing) {
          if (existing.status === UserStatus.SUSPENDED) {
            throw new AccountSuspendedException();
          }
          if (!profile.emailVerified) {
            // Plan §4.5: do not link automatically when Google did not verify the email.
            throw new EmailAlreadyInUseUnverifiedException();
          }
          user = await tx.user.update({
            where: { id: existing.id },
            data: {
              status:
                existing.status === UserStatus.PENDING_VERIFICATION
                  ? UserStatus.ACTIVE
                  : existing.status,
              emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
              lastLoginAt: new Date(),
              firstName: existing.firstName ?? profile.firstName,
              lastName: existing.lastName ?? profile.lastName,
              avatarUrl: existing.avatarUrl ?? profile.avatarUrl,
            },
          });
          await tx.authAccount.create({
            data: {
              userId: user.id,
              provider: AuthProvider.GOOGLE,
              providerAccountId: profile.sub,
              providerEmail: profile.email,
            },
          });
        } else {
          if (!profile.emailVerified) {
            throw new InvalidSessionException(
              'L’adresse email Google doit être vérifiée pour créer un compte.',
            );
          }
          user = await tx.user.create({
            data: {
              email: profile.email,
              passwordHash: null,
              firstName: profile.firstName,
              lastName: profile.lastName,
              avatarUrl: profile.avatarUrl,
              status: UserStatus.ACTIVE,
              emailVerifiedAt: new Date(),
              lastLoginAt: new Date(),
              authAccounts: {
                create: {
                  provider: AuthProvider.GOOGLE,
                  providerAccountId: profile.sub,
                  providerEmail: profile.email,
                },
              },
            },
          });
        }
      }

      if (!user) {
        throw new InvalidSessionException('Impossible de résoudre le compte Google.');
      }

      await tx.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });

      const session = await this.sessions.create(user.id, meta, tx);
      return { session, user };
    });

    return {
      token: created.session.token,
      expiresAt: created.session.expiresAt,
      user: toAuthUser(created.user),
    };
  }
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ah = createHash('sha256').update(a).digest();
  const bh = createHash('sha256').update(b).digest();
  return timingSafeEqual(ah, bh);
}

function decodeJwtPayload(jwt: string): GoogleIdTokenClaims {
  const parts = jwt.split('.');
  if (parts.length < 2) throw new InvalidSessionException('Jeton Google invalide.');
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as GoogleIdTokenClaims;
  } catch {
    throw new InvalidSessionException('Jeton Google invalide.');
  }
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 100) : null;
}

export function sanitizeRedirectTo(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // Only allow same-site relative paths.
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return undefined;
  if (trimmed.includes('\\')) return undefined;
  return trimmed.slice(0, 2048);
}

export function buildOAuthCookieOptions(isProduction: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/api/v1/auth/google',
    maxAge: STATE_TTL_MS,
    secure: isProduction,
  };
}
