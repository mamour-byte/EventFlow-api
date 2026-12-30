import { Policy } from '@nestjs/authorization';
import type { AuthUserPayload } from '../auth.types';

/**
 * Singleton policy validating the @nestjs/authorization wiring at startup and
 * preparing platform-role checks for Phase 2 (organizers / admin endpoints).
 */
@Policy()
export class PlatformPolicy {
  admin(user: AuthUserPayload | null): boolean {
    return user?.platformRole === 'ADMIN' && user.status === 'ACTIVE';
  }
}
