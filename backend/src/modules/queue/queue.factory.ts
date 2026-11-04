import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { AppLogger } from '../../common/logger/app.logger.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { NotificationJobData } from './jobs/notification-job.js';
import { RedisConnectionFactory } from './redis/redis-connection.factory.js';

/**
 * BullMQ queue registration.
 *
 * Keeping construction behind a factory makes the producer lazy (no Redis
 * connection on API boot) and lets tests replace the queue without needing a
 * Redis server.
 */
@Injectable()
export class NotificationQueueFactory {
  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
    private readonly redisConnections: RedisConnectionFactory,
  ) {}

  create(): Queue<NotificationJobData> {
    const queue = new Queue<NotificationJobData>(
      this.config.notificationQueueName,
      {
        connection: this.redisConnections.create('notifyx-api-producer', {
          // Fail the request if Redis is unreachable instead of waiting forever.
          maxRetriesPerRequest: 1,
        }),
        prefix: this.config.redisKeyPrefix,
      },
    );

    queue.on('error', (error: Error) => {
      this.logger.error({
        event: 'queue.error',
        queue: this.config.notificationQueueName,
        error: { name: error.name, message: error.message },
      });
    });

    return queue;
  }
}
