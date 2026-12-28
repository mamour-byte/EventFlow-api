import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Env } from '../../../../config/env.validation';
import { ExpireOrderUseCase } from '../../application/use-cases/expire-order/expire-order.use-case';

@Injectable()
export class OrderExpirationSweeper {
  private readonly logger = new Logger(OrderExpirationSweeper.name);

  constructor(
    private readonly expireOrderUseCase: ExpireOrderUseCase,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'order-expiration-sweeper' })
  async run(): Promise<void> {
    if (this.config.get('NODE_ENV', { infer: true }) === 'test') return;
    try {
      await this.expireOrderUseCase.execute();
    } catch (error) {
      this.logger.error(
        `Expiration sweeper échoué: ${error instanceof Error ? error.message : 'erreur inconnue'}`,
      );
    }
  }
}
