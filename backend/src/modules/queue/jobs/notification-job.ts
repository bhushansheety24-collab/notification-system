import { plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  validateSync,
} from 'class-validator';
import {
  NotificationChannel,
  NotificationPriority,
} from '../../notifications/notifications.enums.js';

/**
 * Payload stored in Redis for one channel delivery.
 *
 * Deliberately contains identifiers and routing metadata only: the rendered
 * body/PII stays in PostgreSQL and the worker re-reads it. That keeps Redis
 * small and makes a job replay safe across payload/schema changes.
 */
export class NotificationJobData {
  @IsUUID()
  notificationId!: string;

  @IsUUID()
  deliveryId!: string;

  @IsUUID()
  userId!: string;

  @IsEnum(NotificationChannel)
  channel!: NotificationChannel;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  eventType!: string;

  @IsEnum(NotificationPriority)
  priority!: NotificationPriority;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  correlationId?: string;

  @IsISO8601()
  enqueuedAt!: string;
}

export class InvalidNotificationJobError extends Error {
  constructor(readonly details: string[]) {
    super('Invalid notification job payload');
    this.name = 'InvalidNotificationJobError';
  }
}

/**
 * Validates untrusted data coming back out of Redis.
 *
 * Redis is transport, not a trusted store: a deploy with an older producer, a
 * manual replay or a malformed entry must fail loudly instead of being passed
 * to a provider adapter.
 */
export function parseNotificationJob(data: unknown): NotificationJobData {
  const instance = plainToInstance(NotificationJobData, data);

  const errors = validateSync(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
  });

  if (errors.length > 0) {
    const details = errors.flatMap((error) =>
      Object.values(error.constraints ?? {}),
    );

    throw new InvalidNotificationJobError(details);
  }

  return instance;
}

/**
 * Stable job id for a notification/channel pair.
 *
 * BullMQ deduplicates on `jobId`, so an idempotent API replay cannot enqueue a
 * second delivery job for the same channel. A manual retry reuses the same job
 * via `job.retry()` rather than creating a second id. Underscore is used as the
 * separator because BullMQ rejects `:` in custom job ids.
 */
export function notificationJobId(
  notificationId: string,
  channel: NotificationChannel,
): string {
  return `${notificationId}_${channel}`;
}
