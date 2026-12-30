import type { ExecutionContext } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import {
  AuthenticationProvider,
  AuthenticationRegistry,
} from '@nestjs/authentication';
import type { AuthenticationResult } from '@nestjs/authentication';
import type {
  AuthSessionPayload,
  AuthUserPayload,
} from '../auth.types';
import { AuthSessionService } from '../session.service';

/**
 * Credential provider backed by the existing Prisma AuthSession table.
 * Registered at order 0 from the constructor (first-party convention).
 *
 * Returns `null` when no credentials are present OR when the token is
 * invalid/expired/revoked: on @Authenticate({ optional: true }) guest order
 * routes that keeps the request anonymous, while protected routes answer 401.
 * Cookie-authenticated mutations are checked for CSRF here.
 */
@Injectable()
export class OpaqueSessionProvider extends AuthenticationProvider<
  AuthUserPayload,
  AuthSessionPayload
> {
  constructor(
    private readonly sessions: AuthSessionService,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this, { order: 0 });
  }

  challenge(): string {
    return 'Bearer';
  }

  async authenticate(
    context: ExecutionContext,
  ): Promise<AuthenticationResult<AuthUserPayload, AuthSessionPayload> | null> {
    if (context.getType() !== 'http') return null;
    const req = context.switchToHttp().getRequest<Request>();
    const { token, byCookie } = this.sessions.extractToken(req);
    if (!token) return null;

    const active = await this.sessions.findActiveByToken(token);
    if (!active) return null;

    if (byCookie) {
      this.sessions.assertCookieCsrf(req);
    }

    return {
      user: active.user,
      session: { id: active.id },
    };
  }
}
