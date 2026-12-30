import type { Request, Response } from 'express';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserStatus } from '../../generated/prisma/client.js';
import { getAppOptions } from '../../config/app.config';
import { getAuthOptions } from '../../config/auth.config';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionContext } from '../../infrastructure/database/prisma.service';
import { randomToken, sha256 } from '../../shared/utils/crypto.util';
import { CsrfForbiddenException } from './auth.exceptions';
import { toAuthUser } from './auth.types';
import type { AuthUserPayload } from './auth.types';

export interface SessionMetadata {
  ipAddress?: string;
  userAgent?: string;
}

export interface ActiveSession {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  user: AuthUserPayload;
}

export interface CreatedSession {
  token: string;
  expiresAt: Date;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Owns AuthSession persistence (PostgreSQL, tokenHash only) and cookie/CSRF
 * transport. Returns `null` on invalid/expired/revoked sessions so
 * @nestjs/authentication's optional routes can stay anonymous and protected
 * routes answer 401.
 */
@Injectable()
export class AuthSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  get ttlMs(): number {
    return getAuthOptions(this.config).sessionTtlMs;
  }

  get cookieName(): string {
    return getAuthOptions(this.config).sessionCookieName;
  }

  get isProduction(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  async create(
    userId: string,
    meta: SessionMetadata = {},
    tx?: TransactionContext,
  ): Promise<CreatedSession> {
    const token = randomToken(32);
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + this.ttlMs);
    const client = tx ?? this.prisma;

    await client.authSession.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
        ipAddress: meta.ipAddress?.trim().slice(0, 45) || null,
        userAgent: meta.userAgent?.trim().slice(0, 512) || null,
      },
    });
    return { token, expiresAt };
  }

  async findActiveByToken(token: string | undefined): Promise<ActiveSession | null> {
    if (!token) return null;
    const row = await this.prisma.authSession.findFirst({
      where: {
        tokenHash: sha256(token),
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { status: UserStatus.ACTIVE },
      },
      include: { user: true },
    });
    if (!row) return null;
    return {
      id: row.id,
      userId: row.userId,
      tokenHash: row.tokenHash,
      expiresAt: row.expiresAt,
      user: toAuthUser(row.user),
    };
  }

  /**
   * Atomic rotation: exactly one concurrent caller can revoke the old token
   * (updateMany guarded by revokedAt IS NULL and expiresAt > now), then inserts
   * a fresh session in the same transaction.
   */
  async rotate(
    oldToken: string,
    meta: SessionMetadata = {},
  ): Promise<(CreatedSession & { user: AuthUserPayload }) | null> {
    return this.prisma.withTransaction(async (tx) => {
      const now = new Date();
      const oldHash = sha256(oldToken);
      const revoked = await tx.authSession.updateMany({
        where: { tokenHash: oldHash, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (revoked.count !== 1) return null;

      const existing = await tx.authSession.findUnique({
        where: { tokenHash: oldHash },
        include: { user: true },
      });
      if (!existing || existing.user.status !== UserStatus.ACTIVE) {
        // Rolls back the revocation.
        return null;
      }

      const created = await this.create(existing.userId, meta, tx);
      return { ...created, user: toAuthUser(existing.user) };
    });
  }

  /** Idempotent revocation of a single session. */
  async revoke(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.prisma.authSession.updateMany({
      where: { tokenHash: sha256(token), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllOtherSessions(
    userId: string,
    currentSessionId: string,
  ): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: { userId, id: { not: currentSessionId }, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  parseCookie(cookieHeader: string, name: string): string | undefined {
    for (const part of cookieHeader.split(';')) {
      const separator = part.indexOf('=');
      if (separator < 0) continue;
      const key = part.slice(0, separator).trim();
      if (key !== name) continue;
      const raw = part.slice(separator + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
    return undefined;
  }

  extractBearer(req: Request): string | undefined {
    const header = req.headers.authorization;
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) return undefined;
    const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
    return match?.[1];
  }

  extractCookie(req: Request): string | undefined {
    const header = req.headers.cookie;
    const value = Array.isArray(header) ? header[0] : header;
    return value ? this.parseCookie(value, this.cookieName) : undefined;
  }

  /** Bearer takes precedence; cookie is a fallback. */
  extractToken(req: Request): { token?: string; byCookie: boolean } {
    const bearer = this.extractBearer(req);
    if (bearer) return { token: bearer, byCookie: false };
    const cookie = this.extractCookie(req);
    return cookie ? { token: cookie, byCookie: true } : { byCookie: false };
  }

  /**
   * §4.2 CSRF: for mutating requests authenticated by cookie, require a trusted
   * Origin (normalized against CORS_ORIGINS) or, when Origin is absent,
   * Sec-Fetch-Site = same-origin/none. Pure Bearer requests are exempt.
   */
  assertCookieCsrf(req: Request): void {
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) return;

    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (origin) {
      let normalized: string;
      try {
        normalized = new URL(origin).origin;
      } catch {
        throw new CsrfForbiddenException();
      }
      const allowed = getAppOptions(this.config).corsOrigins.map((entry) => {
        try {
          return new URL(entry).origin;
        } catch {
          return entry;
        }
      });
      if (!allowed.includes(normalized)) {
        throw new CsrfForbiddenException();
      }
      return;
    }

    const fetchSiteHeader = req.headers['sec-fetch-site'];
    const fetchSite = Array.isArray(fetchSiteHeader)
      ? fetchSiteHeader[0]
      : fetchSiteHeader;
    if (fetchSite === 'same-origin' || fetchSite === 'none') return;
    throw new CsrfForbiddenException();
  }

  setCookie(res: Response, token: string): void {
    res.cookie(this.cookieName, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: this.ttlMs,
      secure: this.isProduction,
    });
  }

  clearCookie(res: Response): void {
    res.clearCookie(this.cookieName, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: this.isProduction,
    });
  }
}
