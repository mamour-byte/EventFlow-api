import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AuthTokenPurpose,
  UserStatus,
} from '../../generated/prisma/client.js';
import { getAuthOptions } from '../../config/auth.config';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { MAILER_PORT } from '../notifications/mailer.port';
import type { MailerPort } from '../notifications/mailer.port';
import { extractSqlOrPrismaCode } from '../../shared/utils/sql-error.util';
import { randomToken } from '../../shared/utils/crypto.util';
import {
  AccountSuspendedException,
  EmailNotVerifiedException,
  InvalidCredentialsException,
  InvalidCurrentPasswordException,
  InvalidOrExpiredTokenException,
  InvalidSessionException,
} from './auth.exceptions';
import { toUserProfile } from './auth.types';
import type { AuthSessionResponseDto, UserProfileDto } from './auth.types';
import type {
  ChangePasswordDto,
  ForgotPasswordDto,
  LoginDto,
  RegisterDto,
  ResetPasswordDto,
  UpdateProfileDto,
} from './dto/auth.dto';
import { AuthPasswordService } from './password.service';
import type { SessionMetadata } from './session.service';
import { AuthSessionService } from './session.service';
import { hashAuthToken } from './token-hasher.util';

const REGISTER_RESPONSE = {
  message:
    'Si un compte peut être créé pour cette adresse, un email de vérification a été envoyé.',
};

const FORGOT_PASSWORD_RESPONSE = {
  message:
    'Si un compte actif correspond à cette adresse, un lien de réinitialisation a été envoyé.',
};

const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Simple application service (§2.1): orchestrates PrismaService, the first-party
 * scrypt PasswordHasher, AuthSession persistence and direct post-commit emails.
 * No Outbox event ever carries a secret auth token.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly passwords: AuthPasswordService,
    private readonly sessions: AuthSessionService,
    @Inject(MAILER_PORT) private readonly mailer: MailerPort,
  ) {}

  async register(dto: RegisterDto): Promise<{ message: string }> {
    // Always perform a scrypt derivation, even for an existing email, to reduce
    // the response-time difference between new and duplicate registrations.
    const passwordHash = await this.passwords.hash(dto.password);
    const email = dto.email.toLowerCase();

    let created: { email: string; token: string };
    try {
      created = await this.prisma.withTransaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            firstName: dto.firstName ?? null,
            lastName: dto.lastName ?? null,
            phone: dto.phone ?? null,
            status: UserStatus.PENDING_VERIFICATION,
          },
          select: { id: true, email: true },
        });
        const token = randomToken(32);
        await tx.authToken.create({
          data: {
            userId: user.id,
            purpose: AuthTokenPurpose.EMAIL_VERIFICATION,
            tokenHash: hashAuthToken(token, this.tokenPepper),
            expiresAt: new Date(Date.now() + VERIFICATION_TTL_MS),
          },
        });
        return { email: user.email, token };
      });
    } catch (error) {
      const code = extractSqlOrPrismaCode(error);
      if (code === 'P2002' || code === '23505') {
        return REGISTER_RESPONSE;
      }
      throw error;
    }

    // Direct post-commit email (secret token stays in memory only).
    await this.sendVerificationEmail(created.email, created.token);
    return REGISTER_RESPONSE;
  }

  async verifyEmail(token: string): Promise<{ message: string }> {
    const tokenHash = hashAuthToken(token, this.tokenPepper);
    const now = new Date();

    await this.prisma.withTransaction(async (tx) => {
      // Guarded update first: PostgreSQL serializes concurrent calls on the
      // row lock, so exactly one call gets count === 1.
      const consumed = await tx.authToken.updateMany({
        where: {
          tokenHash,
          purpose: AuthTokenPurpose.EMAIL_VERIFICATION,
          consumedAt: null,
          expiresAt: { gt: now },
        },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        throw new InvalidOrExpiredTokenException();
      }

      const authToken = await tx.authToken.findUniqueOrThrow({
        where: { tokenHash },
        select: { id: true, userId: true },
      });
      // Never reactivate a SUSPENDED account.
      await tx.user.updateMany({
        where: { id: authToken.userId, status: UserStatus.PENDING_VERIFICATION },
        data: { status: UserStatus.ACTIVE, emailVerifiedAt: now },
      });
      await tx.authToken.updateMany({
        where: {
          userId: authToken.userId,
          purpose: AuthTokenPurpose.EMAIL_VERIFICATION,
          consumedAt: null,
          id: { not: authToken.id },
        },
        data: { consumedAt: now },
      });
    });

    return { message: 'Adresse email vérifiée.' };
  }

  async login(
    dto: LoginDto,
    meta: SessionMetadata,
  ): Promise<AuthSessionResponseDto & { token: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    // ALWAYS verify before any rejection: undefined/null triggers the
    // PasswordHasher's dummy hash, preventing user enumeration by timing.
    const validPassword = await this.passwords.verify(
      dto.password,
      user?.passwordHash,
    );
    if (!user || !validPassword) {
      throw new InvalidCredentialsException();
    }
    if (user.status === UserStatus.SUSPENDED) {
      throw new AccountSuspendedException();
    }
    if (user.status !== UserStatus.ACTIVE || user.emailVerifiedAt === null) {
      throw new EmailNotVerifiedException();
    }

    const session = await this.prisma.withTransaction(async (tx) => {
      const created = await this.sessions.create(user.id, meta, tx);
      await tx.user.updateMany({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });
      return created;
    });

    return {
      accessToken: session.token,
      tokenType: 'Bearer',
      expiresAt: session.expiresAt.toISOString(),
      user: toUserProfile(user),
      token: session.token,
    };
  }

  async refresh(
    oldToken: string,
    meta: SessionMetadata,
  ): Promise<AuthSessionResponseDto & { token: string }> {
    const rotated = await this.sessions.rotate(oldToken, meta);
    if (!rotated) {
      throw new InvalidSessionException();
    }
    return {
      accessToken: rotated.token,
      tokenType: 'Bearer',
      expiresAt: rotated.expiresAt.toISOString(),
      user: toUserProfile(rotated.user),
      token: rotated.token,
    };
  }

  async logout(token: string | undefined): Promise<void> {
    await this.sessions.revoke(token);
  }

  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true, email: true, status: true, passwordHash: true },
    });

    if (user && user.status === UserStatus.ACTIVE && user.passwordHash) {
      const token = randomToken(32);
      await this.prisma.authToken.create({
        data: {
          userId: user.id,
          purpose: AuthTokenPurpose.PASSWORD_RESET,
          tokenHash: hashAuthToken(token, this.tokenPepper),
          expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
        },
      });
      await this.sendPasswordResetEmail(user.email, token);
    }

    return FORGOT_PASSWORD_RESPONSE;
  }

  async resetPassword(
    dto: ResetPasswordDto,
  ): Promise<{ message: string }> {
    const passwordHash = await this.passwords.hash(dto.newPassword);
    const tokenHash = hashAuthToken(dto.token, this.tokenPepper);
    const now = new Date();

    await this.prisma.withTransaction(async (tx) => {
      const consumed = await tx.authToken.updateMany({
        where: {
          tokenHash,
          purpose: AuthTokenPurpose.PASSWORD_RESET,
          consumedAt: null,
          expiresAt: { gt: now },
        },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        throw new InvalidOrExpiredTokenException();
      }

      const authToken = await tx.authToken.findUniqueOrThrow({
        where: { tokenHash },
        select: { id: true, userId: true },
      });
      await tx.user.update({
        where: { id: authToken.userId },
        data: { passwordHash },
      });
      // Revoke every active session of the account.
      await tx.authSession.updateMany({
        where: { userId: authToken.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.authToken.updateMany({
        where: {
          userId: authToken.userId,
          purpose: AuthTokenPurpose.PASSWORD_RESET,
          consumedAt: null,
          id: { not: authToken.id },
        },
        data: { consumedAt: now },
      });
    });

    return { message: 'Mot de passe réinitialisé.' };
  }

  async getProfile(userId: string): Promise<UserProfileDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new InvalidSessionException();
    return toUserProfile(user);
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<UserProfileDto> {
    const data: {
      firstName?: string | null;
      lastName?: string | null;
      phone?: string | null;
      avatarUrl?: string | null;
    } = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.avatarUrl !== undefined) data.avatarUrl = dto.avatarUrl;

    const user = await this.prisma.user.update({
      where: { id: userId },
      data,
    });
    return toUserProfile(user);
  }

  async changePassword(
    userId: string,
    currentSessionId: string,
    dto: ChangePasswordDto,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const valid = await this.passwords.verify(
      dto.currentPassword,
      user?.passwordHash,
    );
    if (!user || !valid) {
      throw new InvalidCurrentPasswordException();
    }

    const passwordHash = await this.passwords.hash(dto.newPassword);
    await this.prisma.withTransaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      // Keep the current session, revoke all other sessions of this user.
      await tx.authSession.updateMany({
        where: {
          userId,
          id: { not: currentSessionId },
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    });
    return { message: 'Mot de passe modifié.' };
  }

  private get tokenPepper(): string | undefined {
    return getAuthOptions(this.config).authTokenSecret;
  }

  private buildLink(path: string, token: string): string {
    return `${getAuthOptions(this.config).appPublicUrl}/${path}?token=${encodeURIComponent(token)}`;
  }

  private async sendVerificationEmail(
    to: string,
    token: string,
  ): Promise<void> {
    const link = this.buildLink('verify-email', token);
    const html = `<!doctype html><html lang="fr"><body style="font-family:Arial,sans-serif;color:#111">
<h1>Vérifiez votre adresse email — EventFlow</h1>
<p>Bienvenue sur EventFlow. Confirmez votre adresse <strong>${escapeHtml(to)}</strong> en cliquant sur le lien ci-dessous (valable 24 heures) :</p>
<p><a href="${escapeHtml(link)}">Vérifier mon adresse email</a></p>
<p>Si vous n'êtes pas à l'origine de cette inscription, ignorez cet email.</p>
</body></html>`;
    await this.sendAuthMail(to, 'Vérifiez votre adresse email — EventFlow', html);
  }

  private async sendPasswordResetEmail(
    to: string,
    token: string,
  ): Promise<void> {
    const link = this.buildLink('reset-password', token);
    const html = `<!doctype html><html lang="fr"><body style="font-family:Arial,sans-serif;color:#111">
<h1>Réinitialisez votre mot de passe — EventFlow</h1>
<p>Une demande de réinitialisation a été effectuée pour le compte <strong>${escapeHtml(to)}</strong>. Ce lien est valable 30 minutes :</p>
<p><a href="${escapeHtml(link)}">Réinitialiser mon mot de passe</a></p>
<p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email et votre mot de passe restera inchangé.</p>
</body></html>`;
    await this.sendAuthMail(
      to,
      'Réinitialisez votre mot de passe — EventFlow',
      html,
    );
  }

  private async sendAuthMail(
    to: string,
    subject: string,
    html: string,
  ): Promise<void> {
    try {
      await this.mailer.sendMail({ to, subject, html });
    } catch (error) {
      // Never log the link, token or email body.
      this.logger.warn(
        `Échec d'envoi de l'email "${subject}" (${error instanceof Error ? error.name : 'erreur inconnue'})`,
      );
    }
  }
}
