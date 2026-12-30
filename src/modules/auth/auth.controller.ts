import type { Request, Response } from 'express';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  CurrentSession,
  CurrentUser,
  Public,
} from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { getAppOptions } from '../../config/app.config';
import { getAuthOptions } from '../../config/auth.config';
import type { Env } from '../../config/env.validation';
import { GoogleOAuthNotConfiguredException, InvalidSessionException } from './auth.exceptions';
import { AuthService } from './auth.service';
import { buildOAuthCookieOptions, GoogleOAuthService } from './google-oauth.service';
import type {
  AuthMessageResponseDto,
  AuthSessionPayload,
  AuthSessionResponseDto,
  AuthUserPayload,
  UserProfileDto,
} from './auth.types';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  googleAuthQuerySchema,
  googleExchangeSchema,
  loginSchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
  updateProfileSchema,
  verifyEmailSchema,
} from './dto/auth.dto';
import type {
  ChangePasswordDto,
  ForgotPasswordDto,
  GoogleAuthQueryDto,
  GoogleExchangeDto,
  LoginDto,
  RegisterDto,
  RefreshDto,
  ResetPasswordDto,
  UpdateProfileDto,
  VerifyEmailDto,
} from './dto/auth.dto';
import { AuthSessionService } from './session.service';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: AuthSessionService,
    private readonly google: GoogleOAuthService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Post('register')
  @Public()
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  register(
    @Body({ schema: registerSchema }) body: RegisterDto,
  ): Promise<AuthMessageResponseDto> {
    return this.auth.register(body);
  }

  @Post('verify-email')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  verifyEmail(
    @Body({ schema: verifyEmailSchema }) body: VerifyEmailDto,
  ): Promise<AuthMessageResponseDto> {
    return this.auth.verifyEmail(body.token);
  }

  @Post('login')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Body({ schema: loginSchema }) body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponseDto> {
    const result = await this.auth.login(body, this.metadata(req));
    this.sessions.setCookie(res, result.token);
    return this.sessionResponse(result);
  }

  @Get('google')
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  googleStart(
    @Query({ schema: googleAuthQuerySchema }) query: GoogleAuthQueryDto,
    @Res() res: Response,
  ): void {
    if (!this.google.isEnabled()) {
      throw new GoogleOAuthNotConfiguredException();
    }
    const { url, cookieValue } = this.google.buildAuthorizationUrl(query.redirectTo);
    res.cookie(
      this.google.getCookieName(),
      cookieValue,
      buildOAuthCookieOptions(getAppOptions(this.config).isProduction),
    );
    res.redirect(url);
  }

  @Get('google/callback')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async googleCallback(
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const callbackUrl = new URL('/auth/callback', getAuthOptions(this.config).appPublicUrl);
    const stateCookieName = this.google.getCookieName();
    const cookieValue = this.readNamedCookie(req, stateCookieName);
    this.clearOAuthCookie(res);

    try {
      const result = await this.google.handleCallback(
        {
          code: typeof req.query.code === 'string' ? req.query.code : undefined,
          state: typeof req.query.state === 'string' ? req.query.state : undefined,
          error: typeof req.query.error === 'string' ? req.query.error : undefined,
        },
        cookieValue,
        this.metadata(req),
      );

      const redirectTo = this.safeRedirectUrl(result.redirectTo);
      redirectTo.searchParams.set('code', result.exchangeCode);
      res.redirect(redirectTo.toString());
    } catch (error) {
      const rawCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      const code = typeof rawCode === 'string' && rawCode.length > 0
        ? rawCode
        : 'GOOGLE_OAUTH_FAILED';
      callbackUrl.searchParams.set('error', code);
      res.redirect(callbackUrl.toString());
    }
  }

  @Post('google/exchange')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async googleExchange(
    @Body({ schema: googleExchangeSchema }) body: GoogleExchangeDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponseDto> {
    const result = await this.google.exchange(body.code);
    if (!result) {
      throw new InvalidSessionException('Code OAuth invalide ou expiré.');
    }
    this.sessions.setCookie(res, result.token);
    return this.sessionResponse(result);
  }

  @Post('refresh')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async refresh(
    @Body({ schema: refreshSchema }) body: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponseDto> {
    const explicitToken = body.token ?? body.accessToken;
    const bearerToken = this.sessions.extractBearer(req);
    const cookieToken = this.sessions.extractCookie(req);
    const token = explicitToken ?? bearerToken ?? cookieToken;
    const byCookie = !explicitToken && !bearerToken && Boolean(cookieToken);
    if (byCookie) {
      // @Public() bypasses AuthenticationGuard, so enforce CSRF explicitly.
      this.sessions.assertCookieCsrf(req);
    }
    if (!token) {
      throw new InvalidSessionException();
    }

    const result = await this.auth.refresh(token, this.metadata(req));
    this.sessions.setCookie(res, result.token);
    return this.sessionResponse(result);
  }

  @Post('logout')
  @Public()
  @HttpCode(204)
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const { token, byCookie } = this.sessions.extractToken(req);
    if (byCookie) {
      this.sessions.assertCookieCsrf(req);
    }
    await this.auth.logout(token);
    this.sessions.clearCookie(res);
  }

  @Post('forgot-password')
  @Public()
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  forgotPassword(
    @Body({ schema: forgotPasswordSchema }) body: ForgotPasswordDto,
  ): Promise<AuthMessageResponseDto> {
    return this.auth.forgotPassword(body);
  }

  @Post('reset-password')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resetPassword(
    @Body({ schema: resetPasswordSchema }) body: ResetPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthMessageResponseDto> {
    const result = await this.auth.resetPassword(body);
    this.sessions.clearCookie(res);
    return result;
  }

  @Get('me')
  @Can.Anyone()
  getMe(@CurrentUser() user: AuthUserPayload): Promise<UserProfileDto> {
    return this.auth.getProfile(user.id);
  }

  @Patch('me')
  @Can.Anyone()
  @HttpCode(200)
  patchMe(
    @CurrentUser() user: AuthUserPayload,
    @Body({ schema: updateProfileSchema }) body: UpdateProfileDto,
  ): Promise<UserProfileDto> {
    return this.auth.updateProfile(user.id, body);
  }

  @Post('change-password')
  @Can.Anyone()
  @HttpCode(200)
  changePassword(
    @CurrentUser() user: AuthUserPayload,
    @CurrentSession() session: AuthSessionPayload | null,
    @Body({ schema: changePasswordSchema }) body: ChangePasswordDto,
  ): Promise<AuthMessageResponseDto> {
    if (!session) {
      throw new InvalidSessionException();
    }
    return this.auth.changePassword(user.id, session.id, body);
  }

  private metadata(req: Request): { ipAddress?: string; userAgent?: string } {
    const ua = req.headers['user-agent'];
    return {
      ipAddress: req.ip,
      userAgent: Array.isArray(ua) ? ua[0] : ua,
    };
  }

  private sessionResponse(
    result: AuthSessionResponseDto & { token: string },
  ): AuthSessionResponseDto {
    return {
      accessToken: result.accessToken,
      tokenType: result.tokenType,
      expiresAt: result.expiresAt,
      user: result.user,
    };
  }

  private readNamedCookie(req: Request, name: string): string | undefined {
    const header = req.headers.cookie;
    const value = Array.isArray(header) ? header[0] : header;
    return value ? this.sessions.parseCookie(value, name) : undefined;
  }

  private clearOAuthCookie(res: Response): void {
    const options = buildOAuthCookieOptions(getAppOptions(this.config).isProduction);
    res.clearCookie(this.google.getCookieName(), {
      httpOnly: options.httpOnly,
      sameSite: options.sameSite,
      path: options.path,
      secure: options.secure,
    });
  }

  private safeRedirectUrl(redirectTo?: string): URL {
    const base = getAuthOptions(this.config).appPublicUrl;
    const fallback = new URL('/auth/callback', base);
    if (!redirectTo || !redirectTo.startsWith('/') || redirectTo.startsWith('//')) {
      return fallback;
    }
    try {
      const url = new URL(redirectTo, base);
      const baseOrigin = new URL(base).origin;
      if (url.origin !== baseOrigin) return fallback;
      return url;
    } catch {
      return fallback;
    }
  }
}
