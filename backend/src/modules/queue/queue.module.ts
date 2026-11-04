import { Module } from '@nestjs/common';
import { DeadLetterService } from './dead-letter/dead-letter.service.js';
import { NotificationQueueProducer } from './producers/notification-queue.producer.js';
import { NotificationQueueFactory } from './queue.factory.js';
import { RedisConnectionFactory } from './redis/redis-connection.factory.js';

/**
 * QueueModule
 *
 * Owns BullMQ registration, Redis connection creation and the typed producer.
 * Consumers run in the worker application, not in the API process.
 *
 * Nothing connects to Redis during API boot: the producer creates its queue on
 * the first enqueue. That keeps health checks and read-only tests independent
 * of Redis availability.
 */
@Module({
  providers: [
    RedisConnectionFactory,
    NotificationQueueFactory,
    NotificationQueueProducer,
    DeadLetterService,
  ],
  exports: [
    RedisConnectionFactory,
    NotificationQueueFactory,
    NotificationQueueProducer,
    DeadLetterService,
  ],
})
export class QueueModule {}
