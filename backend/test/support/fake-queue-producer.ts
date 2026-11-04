import type {
  DeliveryQueueSource,
  NotificationQueueSource,
  RetryDeliveryResult,
} from '../../src/modules/queue/queue.types.js';

export interface EnqueuedBatch {
  notification: NotificationQueueSource;
  deliveries: readonly DeliveryQueueSource[];
  correlationId?: string;
}

export interface RetriedBatch {
  notification: NotificationQueueSource;
  deliveries: readonly DeliveryQueueSource[];
  correlationId?: string;
}

/**
 * In-memory producer used by the HTTP e2e suite.
 *
 * It records the exact handoff the real producer would make to Redis, without
 * requiring a Redis server for tests that are about API behaviour.
 */
export class FakeNotificationQueueProducer {
  enqueued: EnqueuedBatch[] = [];

  retried: RetriedBatch[] = [];

  async enqueueNotification(
    notification: NotificationQueueSource,
    deliveries: readonly DeliveryQueueSource[],
    correlationId?: string,
  ): Promise<void> {
    this.enqueued.push({ notification, deliveries, correlationId });
  }

  async retryNotification(
    notification: NotificationQueueSource,
    deliveries: readonly DeliveryQueueSource[],
    correlationId?: string,
  ): Promise<RetryDeliveryResult[]> {
    this.retried.push({ notification, deliveries, correlationId });

    return deliveries.map((delivery) => ({
      channel: delivery.channel,
      outcome: 'retried',
    }));
  }

  reset(): void {
    this.enqueued = [];
    this.retried = [];
  }
}
