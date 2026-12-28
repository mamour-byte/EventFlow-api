import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { OutboxModule } from '../../infrastructure/queue/outbox.module';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { DevMailerService } from './dev-mailer.service';
import { MAILER_PORT } from './mailer.port';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [DatabaseModule, OutboxModule, StorageModule],
  providers: [
    NotificationsService,
    {
      provide: MAILER_PORT,
      useClass: DevMailerService,
    },
  ],
  exports: [MAILER_PORT],
})
export class NotificationsModule {}
