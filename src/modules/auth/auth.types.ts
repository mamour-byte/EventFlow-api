import type {
  PlatformRole,
  User,
  UserStatus,
} from '../../generated/prisma/client.js';

/**
 * Authenticated user carried on the request by @nestjs/authentication.
 * Never includes passwordHash or any secret.
 */
export interface AuthUserPayload {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  avatarUrl: string | null;
  platformRole: PlatformRole;
  status: UserStatus;
  emailVerifiedAt: Date | null;
}

/** Payload exposed to @CurrentSession(): the AuthSession row UUID only. */
export interface AuthSessionPayload {
  id: string;
}

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: AuthUserPayload;
    session: AuthSessionPayload;
  }
}

export interface UserProfileDto {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  avatarUrl: string | null;
  platformRole: PlatformRole;
  status: UserStatus;
  emailVerifiedAt: string | null;
}

export interface AuthSessionResponseDto {
  accessToken: string;
  tokenType: 'Bearer';
  expiresAt: string;
  user: UserProfileDto;
}

export interface AuthMessageResponseDto {
  message: string;
}

type UserProfileSource = Pick<
  User,
  | 'id'
  | 'email'
  | 'firstName'
  | 'lastName'
  | 'phone'
  | 'avatarUrl'
  | 'platformRole'
  | 'status'
  | 'emailVerifiedAt'
>;

/** Explicit presenter: never spreads a Prisma User row (no passwordHash). */
export function toUserProfile(user: UserProfileSource): UserProfileDto {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    phone: user.phone,
    avatarUrl: user.avatarUrl,
    platformRole: user.platformRole,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt
      ? user.emailVerifiedAt.toISOString()
      : null,
  };
}

/** Explicit mapper from Prisma User to the in-request authentication payload. */
export function toAuthUser(user: User): AuthUserPayload {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    phone: user.phone,
    avatarUrl: user.avatarUrl,
    platformRole: user.platformRole,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt,
  };
}
