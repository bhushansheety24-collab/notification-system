import type { NotificationChannel } from '../../notifications/notifications.enums.js';

export interface DeadLetterQueueJobData {
  deadLetterId: string;
  notificationId: string;
  deliveryId: string;
  channel: NotificationChannel;
  jobId: string | null;
  attemptsMade: number;
  errorName: string | null;
  errorMessage: string | null;
  failedAt: string;
}

export interface DeadLetterResponse {
  id: string;
  notificationId: string;
  deliveryId: string;
  channel: NotificationChannel;
  jobId: string | null;
  attemptsMade: number;
  error: {
    name: string | null;
    message: string | null;
  };
  failedAt: string;
  replayedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeadLetterReplayResponse {
  deadLetter: DeadLetterResponse;
  notificationId: string;
  deliveryId: string;
  channel: NotificationChannel;
  outcome: 'retried' | 'created';
}
