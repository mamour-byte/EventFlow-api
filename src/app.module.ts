import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type Redis from 'ioredis';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { getAppOptions } from './config/app.config';
import { validateEnv, type Env } from './config/env.validation';
import { DatabaseModule } from './infrastructure/database/database.module';
import { HealthModule } from './infrastructure/health/health.module';
import { PaymentGatewayModule } from './infrastructure/payment/payment.module';
import { OutboxModule } from './infrastructure/queue/outbox.module';
import { RedisThrottlerStorage } from './infrastructure/redis/redis-throttler-storage';
import { REDIS_CLIENT } from './infrastructure/redis/redis.constants';
import { RedisModule } from './infrastructure/redis/redis.module';
import { StorageModule } from './infrastructure/storage/storage.module';
import { AuthModule } from './modules/auth/auth.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { TicketTypesModule } from './modules/ticket-types/ticket-types.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { GlobalExceptionFilter } from './shared/filters/global-exception.filter';
import { HttpLoggingInterceptor } from './shared/interceptors/http-logging.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [REDIS_CLIENT, ConfigService],
      useFactory: (
        redis: Redis,
        config: ConfigService<Env, true>,
      ) => {
        const options = getAppOptions(config);
        return {
          storage: new RedisThrottlerStorage(redis),
          skipIf: () => !options.throttle.enabled,
          throttlers: [
            {
              name: 'default',
              ttl: options.throttle.ttlMs,
              limit: options.throttle.limit,
            },
          ],
        };
      },
    }),
    // Order matters: global guards are registered in module traversal order,
    // so ThrottlerGuard runs before AuthenticationGuard and AuthorizationGuard.
    AuthenticationModule.forRoot({}),
    AuthorizationModule.forRoot(),
    DatabaseModule,
    RedisModule,
    OutboxModule,
    StorageModule,
    PaymentGatewayModule,
    HealthModule,
    TicketTypesModule,
    PaymentsModule,
    OrdersModule,
    TicketsModule,
    NotificationsModule,
    AuthModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: HttpLoggingInterceptor,
    },
  ],
})
export class AppModule {}
