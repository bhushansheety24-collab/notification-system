import { Inject, Injectable } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { isPermanentDeliveryFailure } from '../../../common/errors/delivery-error-classifier.js';
import type {
  DeviceToken,
  Notification,
  NotificationDelivery,
  Prisma,
  User,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import { deriveNotificationStatus } from '../../notifications/notification-status.js';
import {
  AttemptStatus,
  NotificationStatus,
} from '../../notifications/notifications.enums.js';
import {
  InvalidNotificationJobError,
  parseNotificationJob,
  type NotificationJobData,
} from '../jobs/notification-job.js';
import type {
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../ports/channel-delivery-handler.js';
import { DeadLetterService } from '../dead-letter/dead-letter.service.js';
import { CHANNEL_DELIVERY_HANDLER } from '../queue.constants.js';

type DeliveryWithNotification = NotificationDelivery & {
  notification: Notification & {
    user: User & { deviceTokens: DeviceToken[] };
  };
};

/**
 * Consumer-side business logic for one channel delivery.
 *
 * The BullMQ `Worker` only owns scheduling, locking and retries. This class
 * owns validation, the state machine and attempt history, which keeps the
 * provider-facing work behind `ChannelDeliveryHandler`.
 */
@Injectable()
export class NotificationJobProcessor {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_DELIVERY_HANDLER)
    private readonly handler: ChannelDeliveryHandler,
    private readonly deadLetters: DeadLetterService,
    private readonly logger: AppLogger,
  ) {}

  async process(job: Job<NotificationJobData>): Promise<void> {
    let data: NotificationJobData;

    try {
      data = parseNotificationJob(job.data);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      this.logger.error({
        event: 'queue.job.invalid',
        jobId: job.id ?? 'unknown',
        error: this.describeError(error),
        details:
          error instanceof InvalidNotificationJobError
            ? error.details
            : undefined,
      });

      // A malformed payload cannot be fixed by retrying it. BullMQ keeps the
      // failed job for inspection instead of silently dropping it.
      throw new UnrecoverableError(message);
    }

    const delivery = await this.loadDelivery(data);

    if (isTerminal(delivery.status)) {
      this.logger.log({
        event: 'queue.job.skipped',
        jobId: job.id ?? 'unknown',
        notificationId: delivery.notificationId,
        deliveryId: delivery.id,
        channel: delivery.channel,
        status: delivery.status,
        reason: 'delivery-already-terminal',
      });

      return;
    }

    const attemptNumber = await this.nextAttemptNumber(delivery.id);

    await this.setDeliveryStatus(delivery, NotificationStatus.PROCESSING);

    this.logger.log({
      event: 'queue.job.processing',
      jobId: job.id ?? 'unknown',
      notificationId: delivery.notificationId,
      deliveryId: delivery.id,
      channel: delivery.channel,
      attemptNumber,
      attemptsMade: job.attemptsMade,
      attempts: job.opts.attempts ?? 1,
    });

    let result: ChannelDeliveryResult;

    try {
      result = await this.handler.deliver({
        notificationId: delivery.notificationId,
        deliveryId: delivery.id,
        userId: delivery.notification.userId,
        recipientEmail: delivery.notification.user.email,
        recipientPhone: delivery.notification.user.phone ?? undefined,
        recipientDeviceTokens: delivery.notification.user.deviceTokens.map(
          (token) => token.token,
        ),
        channel: delivery.channel,
        eventType: delivery.notification.eventType,
        priority: delivery.notification.priority,
        payload: delivery.notification.payload as Record<string, unknown>,
        attemptNumber,
        jobId: job.id ?? 'unknown',
        // Stable across BullMQ retries: if the provider accepted the send but
        // the PostgreSQL update failed, the next execution reuses this key.
        idempotencyKey: `${delivery.notificationId}:${delivery.channel}:${attemptNumber}`,
        ...(data.correlationId
          ? { correlationId: data.correlationId }
          : {}),
      });
    } catch (error) {
      const finalAttempt = this.isFinalAttempt(job, error);

      await this.recordFailure(
        delivery,
        attemptNumber,
        error,
        finalAttempt,
      ).catch((recordError: unknown) => {
        this.logger.error({
          event: 'queue.job.failure-record.failed',
          jobId: job.id ?? 'unknown',
          notificationId: delivery.notificationId,
          deliveryId: delivery.id,
          channel: delivery.channel,
          error: this.describeError(recordError),
        });
      });

      await this.refreshNotificationStatus(delivery.notificationId).catch(
        (refreshError: unknown) => {
          this.logger.error({
            event: 'queue.job.status-refresh.failed',
            jobId: job.id ?? 'unknown',
            notificationId: delivery.notificationId,
            deliveryId: delivery.id,
            channel: delivery.channel,
            error: this.describeError(refreshError),
          });
        },
      );

      this.logger.warn({
        event: 'queue.job.attempt.failed',
        jobId: job.id ?? 'unknown',
        notificationId: delivery.notificationId,
        deliveryId: delivery.id,
        channel: delivery.channel,
        attemptNumber,
        finalAttempt,
        error: this.describeError(error),
      });

      if (finalAttempt) {
        await this.deadLetters.record(
          { id: job.id, attemptsMade: job.attemptsMade },
          {
            id: delivery.id,
            notificationId: delivery.notificationId,
            channel: delivery.channel,
          },
          error,
        ).catch((recordError: unknown) => {
          this.logger.error({
            event: 'queue.job.dead-letter.record.failed',
            jobId: job.id ?? 'unknown',
            notificationId: delivery.notificationId,
            deliveryId: delivery.id,
            channel: delivery.channel,
            error: this.describeError(recordError),
          });
        });
      }

      throw error;
    }

    await this.recordSuccess(delivery, attemptNumber, result);

    await this.refreshNotificationStatus(delivery.notificationId).catch(
      (refreshError: unknown) => {
        this.logger.error({
          event: 'queue.job.status-refresh.failed',
          jobId: job.id ?? 'unknown',
          notificationId: delivery.notificationId,
          deliveryId: delivery.id,
          channel: delivery.channel,
          error: this.describeError(refreshError),
        });
      },
    );

    this.logger.log({
      event: 'queue.job.succeeded',
      jobId: job.id ?? 'unknown',
      notificationId: delivery.notificationId,
      deliveryId: delivery.id,
      channel: delivery.channel,
      attemptNumber,
      provider: result.provider,
    });
  }

  private async loadDelivery(
    data: NotificationJobData,
  ): Promise<DeliveryWithNotification> {
    const delivery = await this.prisma.notificationDelivery.findUnique({
      where: { id: data.deliveryId },
      include: {
        notification: { include: { user: { include: { deviceTokens: true } } } },
      },
    });

    if (!delivery) {
      throw new UnrecoverableError(
        `Delivery ${data.deliveryId} was not found`,
      );
    }

    if (
      delivery.notificationId !== data.notificationId ||
      delivery.channel !== data.channel
    ) {
      const error = new Error(
        'Notification job payload does not match its delivery',
      );

      await this.recordFailure(
        delivery,
        await this.nextAttemptNumber(delivery.id),
        error,
        true,
      ).catch((recordError: unknown) => {
        this.logger.error({
          event: 'queue.job.failure-record.failed',
          notificationId: delivery.notificationId,
          deliveryId: delivery.id,
          channel: delivery.channel,
          error: this.describeError(recordError),
        });
      });

      await this.deadLetters.record(
        { id: undefined, attemptsMade: 0 },
        {
          id: delivery.id,
          notificationId: delivery.notificationId,
          channel: delivery.channel,
        },
        error,
      ).catch((recordError: unknown) => {
        this.logger.error({
          event: 'queue.job.dead-letter.record.failed',
          notificationId: delivery.notificationId,
          deliveryId: delivery.id,
          channel: delivery.channel,
          error: this.describeError(recordError),
        });
      });

      throw new UnrecoverableError(error.message);
    }

    return delivery;
  }

  private async nextAttemptNumber(deliveryId: string): Promise<number> {
    const previous = await this.prisma.notificationAttempt.count({
      where: { deliveryId },
    });

    return previous + 1;
  }

  private async setDeliveryStatus(
    delivery: DeliveryWithNotification,
    status: NotificationStatus,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status },
      });

      await this.updateNotificationStatus(tx, delivery.notificationId);
    });
  }

  private async recordSuccess(
    delivery: DeliveryWithNotification,
    attemptNumber: number,
    result: ChannelDeliveryResult,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.notificationAttempt.create({
        data: {
          deliveryId: delivery.id,
          provider: result.provider,
          attemptNumber,
          status: AttemptStatus.SUCCESS,
          providerMessageId: result.providerMessageId ?? null,
        },
      });

      const deliveryStatus =
        result.status === 'delivered'
          ? NotificationStatus.DELIVERED
          : NotificationStatus.SENT;

      await tx.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status: deliveryStatus },
      });

      await this.updateNotificationStatus(tx, delivery.notificationId);
    });
  }

  private async recordFailure(
    delivery: DeliveryWithNotification,
    attemptNumber: number,
    error: unknown,
    finalAttempt: boolean,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.notificationAttempt.create({
        data: {
          deliveryId: delivery.id,
          provider:
            (error as { provider?: string }).provider ??
            this.handler.providerFor?.(delivery.channel) ??
            this.handler.provider,
          attemptNumber,
          status: AttemptStatus.FAILED,
          errorMessage: this.errorMessage(error),
        },
      });

      await tx.notificationDelivery.update({
        where: { id: delivery.id },
        data: {
          // While BullMQ still has retries left the delivery is queued again;
          // only the final failure becomes terminal.
          status: finalAttempt
            ? NotificationStatus.FAILED
            : NotificationStatus.QUEUED,
        },
      });

      await this.updateNotificationStatus(tx, delivery.notificationId);
    });
  }

  private async updateNotificationStatus(
    tx: Prisma.TransactionClient,
    notificationId: string,
  ): Promise<void> {
    const deliveries = await tx.notificationDelivery.findMany({
      where: { notificationId },
      select: { status: true },
    });

    await tx.notification.update({
      where: { id: notificationId },
      data: { status: deriveNotificationStatus(deliveries) },
    });
  }

  /**
   * Re-reads the roll-up after the job transaction commits.
   *
   * Two workers can finish different channels at the same time and each may
   * have derived a roll-up from a snapshot that did not include the other
   * commit. The optimistic `updateMany` plus a short retry loop converges on
   * the final state without holding a notification row lock across provider
   * calls.
   */
  private async refreshNotificationStatus(
    notificationId: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [notification, deliveries] = await Promise.all([
        this.prisma.notification.findUnique({
          where: { id: notificationId },
          select: { status: true },
        }),
        this.prisma.notificationDelivery.findMany({
          where: { notificationId },
          select: { status: true },
        }),
      ]);

      if (!notification) {
        return;
      }

      const nextStatus = deriveNotificationStatus(deliveries);

      if (nextStatus === notification.status) {
        return;
      }

      await this.prisma.notification.updateMany({
        where: { id: notificationId, status: notification.status },
        data: { status: nextStatus },
      });
    }
  }

  private isFinalAttempt(
    job: Job<NotificationJobData>,
    error: unknown,
  ): boolean {
    // Provider adapters classify their own failures through `retryable`;
    // UnrecoverableError covers business-level permanent failures such as an
    // invalid recipient or expired device token. Everything else defaults to
    // retryable (usually a timeout/network problem).
    if (isPermanentDeliveryFailure(error)) {
      return true;
    }

    const attempts = job.opts.attempts ?? 1;
    return job.attemptsMade + 1 >= attempts;
  }

  private errorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.slice(0, 1_000);
  }

  private describeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }

    return { name: 'Error', message: String(error) };
  }
}

function isTerminal(status: NotificationStatus): boolean {
  return (
    status === NotificationStatus.SENT ||
    status === NotificationStatus.DELIVERED ||
    status === NotificationStatus.CANCELLED ||
    status === NotificationStatus.SUPPRESSED
  );
}
