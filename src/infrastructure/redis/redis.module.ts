import {
  Inject,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { getRedisOptions } from '../../config/redis.config';
import type { Env } from '../../config/env.validation';
import { REDIS_CLIENT } from './redis.constants';

@Injectable()
class RedisLifecycle implements OnModuleDestroy {
  private readonly logger = new Logger(RedisLifecycle.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onModuleDestroy(): Promise<void> {
    try {
      if (this.redis.status === 'ready' || this.redis.status === 'connect') {
        await this.redis.quit();
      } else {
        this.redis.disconnect();
      }
    } catch (error) {
      this.redis.disconnect();
      this.logger.warn(
        `Erreur lors de la fermeture de Redis: ${error instanceof Error ? error.message : 'inconnue'}`,
      );
    }
  }
}

@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): Redis => {
        const { url } = getRedisOptions(config);
        const logger = new Logger('RedisClient');
        let lastErrorLoggedAt = 0;
        const client = new Redis(url, {
          maxRetriesPerRequest: 3,
          retryStrategy: (times) => Math.min(times * 200, 2_000),
          enableOfflineQueue: true,
          connectTimeout: 5_000,
        });
        client.on('error', (error: Error) => {
          const now = Date.now();
          if (now - lastErrorLoggedAt > 10_000) {
            lastErrorLoggedAt = now;
            logger.error(`Connexion Redis en erreur: ${error.message}`);
          }
        });
        return client;
      },
    },
    RedisLifecycle,
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule {}
