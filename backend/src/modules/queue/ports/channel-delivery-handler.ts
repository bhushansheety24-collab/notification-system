import type {
  NotificationChannel,
  NotificationPriority,
} from '../../notifications/notifications.enums.js';

/**
 * Everything a channel adapter needs to render and send one delivery.
 *
 * The payload is read from PostgreSQL by the worker, not from the Redis job,
 * so this port is also the boundary where future email/SMS/push adapters plug
 * in without knowing anything about BullMQ.
 */
export interface ChannelDeliveryContext {
  notificationId: string;
  deliveryId: string;
  userId: string;
  recipientEmail?: string;
  recipientPhone?: string;
  recipientDeviceTokens?: string[];
  channel: NotificationChannel;
  eventType: string;
  priority: NotificationPriority;
  payload: Record<string, unknown>;
  attemptNumber: number;
  jobId: string;
  /**
   * Stable key for one provider send attempt.
   *
   * It is derived from persistent identifiers, not the BullMQ retry counter, so
   * retries after a database write failure reuse the same key. Providers that
   * support request idempotency (currently Resend) can use it to avoid a second
   * send when the first one was accepted but its result was not persisted.
   */
  idempotencyKey?: string;
  correlationId?: string;
}

export interface ChannelDeliveryResult {
  provider: string;
  providerMessageId?: string;
  status?: 'accepted' | 'sent' | 'delivered' | 'failed';
}

/**
 * Provider-independent delivery port.
 *
 * The worker only knows this interface. Concrete adapters (Resend, Twilio,
 * FCM) are added later and can be swapped without changing queue or lifecycle
 * code.
 */
export interface ChannelDeliveryHandler {
  readonly provider: string;
  /**
   * Returns the concrete provider that owns a channel, when the handler is a
   * router or failover wrapper. Falls back to `provider` for simple handlers.
   */
  providerFor?(channel: NotificationChannel): string;
  deliver(context: ChannelDeliveryContext): Promise<ChannelDeliveryResult>;
}
