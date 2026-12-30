import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleOAuthService } from './google-oauth.service';
import { AuthPasswordService } from './password.service';
import { PlatformPolicy } from './policies/platform.policy';
import { OpaqueSessionProvider } from './providers/opaque-session.provider';
import { AuthSessionService } from './session.service';

@Module({
  imports: [DatabaseModule, NotificationsModule, RedisModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthPasswordService,
    AuthSessionService,
    GoogleOAuthService,
    OpaqueSessionProvider,
    PlatformPolicy,
  ],
})
export class AuthModule {}
