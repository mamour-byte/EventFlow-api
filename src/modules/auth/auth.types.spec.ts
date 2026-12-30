import { PlatformRole, UserStatus } from '../../generated/prisma/client.js';
import { toAuthUser, toUserProfile } from './auth.types';

const rawUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'client@example.sn',
  passwordHash: 'scrypt$SUPER_SECRET_HASH',
  firstName: 'Awa',
  lastName: 'Diop',
  phone: '+221770000000',
  avatarUrl: null,
  platformRole: PlatformRole.USER,
  status: UserStatus.ACTIVE,
  emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
  lastLoginAt: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('auth.types presenters', () => {
  it('exposes the public profile without passwordHash or internal columns', () => {
    const dto = toUserProfile(rawUser);
    expect(dto).toEqual({
      id: rawUser.id,
      email: rawUser.email,
      firstName: rawUser.firstName,
      lastName: rawUser.lastName,
      phone: rawUser.phone,
      avatarUrl: null,
      platformRole: PlatformRole.USER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(JSON.stringify(dto)).not.toContain('passwordHash');
    expect(JSON.stringify(dto)).not.toContain('scrypt$');
  });

  it('maps the in-request AuthUserPayload without secrets', () => {
    const payload = toAuthUser(rawUser);
    expect(payload.id).toBe(rawUser.id);
    expect(payload.email).toBe(rawUser.email);
    expect(payload.emailVerifiedAt).toEqual(rawUser.emailVerifiedAt);
    expect(JSON.stringify(payload)).not.toContain('passwordHash');
  });
});
