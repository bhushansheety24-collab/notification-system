import { Module } from '@nestjs/common';
import { DeadLetterReplayGuard } from '../queue/dead-letter/dead-letter-replay.guard.js';
import { DeadLettersController } from '../queue/dead-letter/dead-letter.controller.js';
import { QueueModule } from '../queue/queue.module.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';

/**
 * NotificationsModule
 *
 * Owns the notification aggregate: intake, idempotency, lifecycle state and
 * read APIs. Delivery execution lives in the worker application, not here.
 *
 * PrismaModule is global, so the service can inject PrismaService without
 * importing infrastructure into this feature module. QueueModule supplies the
 * producer, which only hands work to Redis; it never executes a provider call.
 */
@Module({
  imports: [QueueModule],
  controllers: [NotificationsController, DeadLettersController],
  providers: [NotificationsService, DeadLetterReplayGuard, RateLimitGuard],
  exports: [NotificationsService],
})
export class NotificationsModule {}
