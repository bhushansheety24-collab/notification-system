import type {
  NotificationChannel,
  NotificationPriority,
} from '../notifications/notifications.enums.js';

/**
 * Minimal view of a notification that the queue layer needs.
 *
 * Prisma entities are structurally compatible with this, so the service can
 * pass its records without the queue module importing the notifications
 * feature's mapper or repository types.
 */
export interface NotificationQueueSource {
  id: string;
  userId: string;
  eventType: string;
  priority: NotificationPriority;
}

export interface DeliveryQueueSource {
  id: string;
  channel: NotificationChannel;
}

export type RetryJobOutcome = 'retried' | 'created' | 'in-flight';

export interface RetryDeliveryResult {
  channel: NotificationChannel;
  outcome: RetryJobOutcome;
}
