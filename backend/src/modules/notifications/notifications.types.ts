import type {
  AttemptStatus,
  NotificationChannel,
  NotificationPriority,
  NotificationStatus,
} from './notifications.enums.js';

export interface NotificationDeliveryResponse {
  id: string;
  channel: NotificationChannel;
  status: NotificationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationResponse {
  id: string;
  userId: string;
  eventType: string;
  priority: NotificationPriority;
  status: NotificationStatus;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deliveries: NotificationDeliveryResponse[];
}

export interface NotificationAttemptResponse {
  id: string;
  deliveryId: string;
  channel: NotificationChannel;
  provider: string;
  attemptNumber: number;
  status: AttemptStatus;
  errorMessage: string | null;
  createdAt: string;
}

export interface PaginationMeta {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: PaginationMeta;
}

export interface CreateNotificationResponse {
  data: NotificationResponse;
  meta: {
    duplicate: boolean;
  };
}

export interface RetryNotificationResponse {
  data: NotificationResponse;
  meta: {
    retriedChannels: NotificationChannel[];
  };
}
