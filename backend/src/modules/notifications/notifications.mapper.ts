import type {
  Notification,
  NotificationAttempt,
  NotificationDelivery,
} from '../../generated/prisma/client.js';
import type {
  NotificationAttemptResponse,
  NotificationDeliveryResponse,
  NotificationResponse,
} from './notifications.types.js';

export type NotificationWithDeliveries = Notification & {
  deliveries: NotificationDelivery[];
};

export type AttemptWithDeliveryChannel = NotificationAttempt & {
  delivery: Pick<NotificationDelivery, 'channel'>;
};

export function toDeliveryResponse(
  delivery: NotificationDelivery,
): NotificationDeliveryResponse {
  return {
    id: delivery.id,
    channel: delivery.channel,
    status: delivery.status,
    createdAt: delivery.createdAt.toISOString(),
    updatedAt: delivery.updatedAt.toISOString(),
  };
}

export function toNotificationResponse(
  notification: NotificationWithDeliveries,
): NotificationResponse {
  return {
    id: notification.id,
    userId: notification.userId,
    eventType: notification.eventType,
    priority: notification.priority,
    status: notification.status,
    idempotencyKey: notification.idempotencyKey,
    payload: notification.payload as Record<string, unknown>,
    createdAt: notification.createdAt.toISOString(),
    updatedAt: notification.updatedAt.toISOString(),
    deliveries: notification.deliveries.map(toDeliveryResponse),
  };
}

export function toAttemptResponse(
  attempt: AttemptWithDeliveryChannel,
): NotificationAttemptResponse {
  return {
    id: attempt.id,
    deliveryId: attempt.deliveryId,
    channel: attempt.delivery.channel,
    provider: attempt.provider,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    errorMessage: attempt.errorMessage,
    createdAt: attempt.createdAt.toISOString(),
  };
}
