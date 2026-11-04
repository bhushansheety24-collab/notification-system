import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ErrorCode } from '../../common/errors/error-code.js';
import { AppLogger } from '../../common/logger/app.logger.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { NotificationQueueProducer } from '../queue/producers/notification-queue.producer.js';
import type { CreateNotificationDto } from './dto/create-notification.dto.js';
import type { ListAttemptsQueryDto } from './dto/list-attempts-query.dto.js';
import type { ListNotificationsQueryDto } from './dto/list-notifications-query.dto.js';
import type { RetryNotificationDto } from './dto/retry-notification.dto.js';
import {
  NotificationChannel,
  NotificationPriority,
  NotificationStatus,
} from './notifications.enums.js';
import {
  toAttemptResponse,
  toNotificationResponse,
  type NotificationWithDeliveries,
} from './notifications.mapper.js';
import { deriveNotificationStatus } from './notification-status.js';
import type {
  NotificationAttemptResponse,
  NotificationResponse,
  PaginatedResponse,
} from './notifications.types.js';

const DEFAULT_LIMIT = 20;

interface CreateNotificationResult {
  notification: NotificationResponse;
  duplicate: boolean;
}

interface RetryNotificationResult {
  notification: NotificationResponse;
  retriedChannels: NotificationChannel[];
}

interface DeliveryState {
  id: string;
  channel: NotificationChannel;
  status: NotificationStatus;
}

/**
 * Notification intake and read model.
 *
 * Responsibilities:
 *   - enforce idempotency per `(userId, idempotencyKey)`;
 *   - persist one independent delivery row per requested channel;
 *   - hand every delivery to the BullMQ producer without waiting for it;
 *   - expose paginated reads and manual retry controls.
 *
 * It never calls an email/SMS/push provider. Delivery execution belongs to the
 * worker, which claims `QUEUED` deliveries in a separate process.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queueProducer: NotificationQueueProducer,
    private readonly logger: AppLogger,
  ) {}

  async create(
    dto: CreateNotificationDto,
    correlationId?: string,
    idempotencyKeyOverride?: string,
  ): Promise<CreateNotificationResult> {
    const idempotencyKey = (
      dto.idempotencyKey ?? idempotencyKeyOverride
    )?.trim();

    if (!idempotencyKey) {
      throw new BadRequestException({
        code: ErrorCode.IdempotencyKeyRequired,
        message: 'An idempotency key is required',
      });
    }

    const requestHash = this.requestHash(dto, idempotencyKey);

    // Fast path: an exact replay should not touch the write path at all.
    const existing = await this.findByUserAndKey(dto.userId, idempotencyKey);
    if (existing) {
      this.assertSameRequest(existing, requestHash);

      const queued = await this.ensureQueued(existing, correlationId);

      return {
        notification: toNotificationResponse(queued),
        duplicate: true,
      };
    }

    try {
      const notification = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: dto.userId },
          select: { id: true },
        });

        if (!user) {
          throw new NotFoundException({
            code: ErrorCode.UserNotFound,
            message: `User ${dto.userId} was not found`,
          });
        }

        return tx.notification.create({
          data: {
            userId: dto.userId,
            eventType: dto.eventType,
            priority: dto.priority ?? NotificationPriority.NORMAL,
            idempotencyKey,
            idempotencyRequestHash: requestHash,
            payload: dto.payload as Prisma.InputJsonValue,
            // One row per channel. A worker can update EMAIL without touching
            // the SMS row, which is what "tracked independently" requires.
            deliveries: {
              create: dto.channels.map((channel) => ({
                channel,
                status: NotificationStatus.PENDING,
              })),
            },
          },
          include: {
            deliveries: { orderBy: { channel: 'asc' } },
          },
        });
      });

      const queued = await this.enqueueAndMarkQueued(
        notification,
        correlationId,
      );

      return {
        notification: toNotificationResponse(queued),
        duplicate: false,
      };
    } catch (error) {
      // Two concurrent requests can both pass the fast-path check. The database
      // unique constraint decides the winner; the loser reads the winner.
      if (this.prismaErrorCode(error) === 'P2002') {
        const raced = await this.findByUserAndKey(dto.userId, idempotencyKey);
        if (raced) {
          this.assertSameRequest(raced, requestHash);

          const queued = await this.ensureQueued(raced, correlationId);

          return {
            notification: toNotificationResponse(queued),
            duplicate: true,
          };
        }
      }

      // The user was deleted between the existence check and the insert.
      if (this.prismaErrorCode(error) === 'P2003') {
        throw new NotFoundException({
          code: ErrorCode.UserNotFound,
          message: `User ${dto.userId} was not found`,
        });
      }

      throw error;
    }
  }

  async list(
    query: ListNotificationsQueryDto,
  ): Promise<PaginatedResponse<NotificationResponse>> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const where: Prisma.NotificationWhereInput = {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.userId !== undefined ? { userId: query.userId } : {}),
    };

    const rows = await this.prisma.notification.findMany({
      where,
      include: {
        deliveries: { orderBy: { channel: 'asc' } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    return {
      data: page.map(toNotificationResponse),
      meta: {
        limit,
        hasMore,
        nextCursor: hasMore ? page[page.length - 1].id : null,
      },
    };
  }

  async getById(id: string): Promise<NotificationResponse> {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
      include: {
        deliveries: { orderBy: { channel: 'asc' } },
      },
    });

    if (!notification) {
      throw this.notificationNotFound(id);
    }

    return toNotificationResponse(notification);
  }

  async listAttempts(
    notificationId: string,
    query: ListAttemptsQueryDto,
  ): Promise<PaginatedResponse<NotificationAttemptResponse>> {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
      select: { id: true },
    });

    if (!notification) {
      throw this.notificationNotFound(notificationId);
    }

    const limit = query.limit ?? DEFAULT_LIMIT;
    const rows = await this.prisma.notificationAttempt.findMany({
      where: { delivery: { notificationId } },
      include: { delivery: { select: { channel: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    return {
      data: page.map(toAttemptResponse),
      meta: {
        limit,
        hasMore,
        nextCursor: hasMore ? page[page.length - 1].id : null,
      },
    };
  }

  /**
   * Re-activates failed deliveries.
   *
   * The BullMQ job is retried before PostgreSQL is moved to `QUEUED`. If Redis
   * is unavailable the deliveries stay `FAILED`, so the caller can retry the
   * request safely. The database update is conditional on `FAILED`, which means
   * a worker that wins the race can set `SENT` without being overwritten.
   *
   * No attempt row is written here: attempts represent actual provider calls,
   * and the worker owns those.
   */
  async retry(
    id: string,
    dto: RetryNotificationDto,
    correlationId?: string,
  ): Promise<RetryNotificationResult> {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
      include: { deliveries: true },
    });

    if (!notification) {
      throw this.notificationNotFound(id);
    }

    const byChannel = new Map(
      notification.deliveries.map((delivery) => [
        delivery.channel,
        delivery,
      ]),
    );

    let targets: DeliveryState[] = notification.deliveries;

    if (dto.channels) {
      const missing = dto.channels.filter(
        (channel) => !byChannel.has(channel),
      );

      if (missing.length > 0) {
        throw new NotFoundException({
          code: ErrorCode.DeliveryNotFound,
          message: `Notification ${id} has no delivery for: ${missing.join(', ')}`,
          details: { channels: missing },
        });
      }

      targets = dto.channels.map(
        (channel) => byChannel.get(channel) as DeliveryState,
      );
    }

    const retryable = targets.filter(
      (delivery) => delivery.status === NotificationStatus.FAILED,
    );
    const blocked = targets.filter(
      (delivery) => delivery.status !== NotificationStatus.FAILED,
    );

    if (retryable.length === 0) {
      throw new ConflictException({
        code: ErrorCode.NoRetryableDeliveries,
        message: 'No failed deliveries are available for retry',
        details: {
          deliveries: blocked.map(({ channel, status }) => ({
            channel,
            status,
          })),
        },
      });
    }

    if (blocked.length > 0) {
      throw new ConflictException({
        code: ErrorCode.DeliveryNotRetryable,
        message: 'Only failed deliveries can be retried',
        details: {
          deliveries: blocked.map(({ channel, status }) => ({
            channel,
            status,
          })),
        },
      });
    }

    let outcomes: Awaited<
      ReturnType<NotificationQueueProducer['retryNotification']>
    >;

    try {
      outcomes = await this.queueProducer.retryNotification(
        notification,
        retryable,
        correlationId,
      );
    } catch (error) {
      this.logger.error({
        event: 'notification.retry.enqueue.failed',
        notificationId: id,
        channels: retryable.map((delivery) => delivery.channel),
        error: this.describeError(error),
      });

      throw new ServiceUnavailableException({
        code: ErrorCode.QueueUnavailable,
        message: 'Failed deliveries could not be queued for retry',
        details: { notificationId: id },
      });
    }

    const requeuedChannels = new Set(
      outcomes
        .filter((outcome) => outcome.outcome !== 'in-flight')
        .map((outcome) => outcome.channel),
    );
    const requeued = retryable.filter((delivery) =>
      requeuedChannels.has(delivery.channel),
    );
    const inFlight = outcomes.filter(
      (outcome) => outcome.outcome === 'in-flight',
    );

    if (inFlight.length > 0) {
      this.logger.warn({
        event: 'notification.retry.in-flight',
        notificationId: id,
        channels: inFlight.map((outcome) => outcome.channel),
      });
    }

    if (requeued.length === 0) {
      throw new ConflictException({
        code: ErrorCode.DeliveryRetryInProgress,
        message: 'Delivery retry is already in progress',
        details: {
          deliveries: inFlight.map((outcome) => ({
            channel: outcome.channel,
            status: NotificationStatus.FAILED,
          })),
        },
      });
    }

    const retriedIds = new Set(requeued.map((delivery) => delivery.id));

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.notificationDelivery.updateMany({
        where: {
          id: { in: [...retriedIds] },
          status: NotificationStatus.FAILED,
        },
        data: { status: NotificationStatus.QUEUED },
      });

      const current = await tx.notification.findUnique({
        where: { id },
        include: { deliveries: true },
      });

      if (!current) {
        throw this.notificationNotFound(id);
      }

      const nextStatus = deriveNotificationStatus(current.deliveries);

      if (nextStatus !== current.status) {
        // Same optimistic guard as markQueued: a worker may have moved the
        // notification to PROCESSING/SENT while this request was in flight.
        await tx.notification.updateMany({
          where: { id, status: current.status },
          data: { status: nextStatus },
        });
      }

      const latest = await tx.notification.findUnique({
        where: { id },
        include: { deliveries: { orderBy: { channel: 'asc' } } },
      });

      return latest ?? current;
    });

    return {
      notification: toNotificationResponse(updated),
      retriedChannels: requeued.map((delivery) => delivery.channel),
    };
  }

  private async ensureQueued(
    notification: NotificationWithDeliveries,
    correlationId?: string,
  ): Promise<NotificationWithDeliveries> {
    const pending = notification.deliveries.filter(
      (delivery) => delivery.status === NotificationStatus.PENDING,
    );

    if (pending.length === 0) {
      return notification;
    }

    return this.enqueueAndMarkQueued(notification, correlationId);
  }

  private async enqueueAndMarkQueued(
    notification: NotificationWithDeliveries,
    correlationId?: string,
  ): Promise<NotificationWithDeliveries> {
    const pending = notification.deliveries.filter(
      (delivery) => delivery.status === NotificationStatus.PENDING,
    );

    if (pending.length === 0) {
      return notification;
    }

    try {
      await this.queueProducer.enqueueNotification(
        notification,
        pending,
        correlationId,
      );
    } catch (error) {
      this.logger.error({
        event: 'notification.enqueue.failed',
        notificationId: notification.id,
        channels: pending.map((delivery) => delivery.channel),
        error: this.describeError(error),
      });

      // PostgreSQL already has the notification. Returning 503 tells the client
      // the request was not fully accepted; replaying the same idempotency key
      // will enqueue the still-PENDING deliveries.
      throw new ServiceUnavailableException({
        code: ErrorCode.QueueUnavailable,
        message:
          'Notification was saved but could not be queued for delivery',
        details: { notificationId: notification.id },
      });
    }

    return this.markQueued(
      notification,
      pending.map((delivery) => delivery.id),
    );
  }

  private async markQueued(
    notification: NotificationWithDeliveries,
    deliveryIds: readonly string[],
  ): Promise<NotificationWithDeliveries> {
    const targetIds = new Set(deliveryIds);

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.notification.findUnique({
        where: { id: notification.id },
        include: { deliveries: true },
      });

      if (!current) {
        throw this.notificationNotFound(notification.id);
      }

      const pendingIds = new Set(
        current.deliveries
          .filter(
            (delivery) =>
              targetIds.has(delivery.id) &&
              delivery.status === NotificationStatus.PENDING,
          )
          .map((delivery) => delivery.id),
      );

      if (pendingIds.size === 0) {
        return current;
      }

      await tx.notificationDelivery.updateMany({
        where: {
          id: { in: [...pendingIds] },
          status: NotificationStatus.PENDING,
        },
        data: { status: NotificationStatus.QUEUED },
      });

      const nextDeliveries = current.deliveries.map((delivery) => {
        if (pendingIds.has(delivery.id)) {
          return { ...delivery, status: NotificationStatus.QUEUED };
        }

        return delivery;
      });
      const nextStatus = deriveNotificationStatus(nextDeliveries);

      if (nextStatus !== current.status) {
        // Optimistic update: if a worker changed the notification status after
        // our read, do not overwrite its more recent state.
        await tx.notification.updateMany({
          where: { id: current.id, status: current.status },
          data: { status: nextStatus },
        });
      }

      const latest = await tx.notification.findUnique({
        where: { id: current.id },
        include: { deliveries: { orderBy: { channel: 'asc' } } },
      });

      return latest ?? current;
    });
  }

  private describeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }

    return { name: 'Error', message: String(error) };
  }

  private findByUserAndKey(userId: string, idempotencyKey: string) {
    return this.prisma.notification.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
      include: {
        deliveries: { orderBy: { channel: 'asc' } },
      },
    });
  }

  private requestHash(
    dto: CreateNotificationDto,
    idempotencyKey: string,
  ): string {
    const canonical = {
      userId: dto.userId,
      eventType: dto.eventType,
      channels: [...dto.channels].sort(),
      priority: dto.priority ?? NotificationPriority.NORMAL,
      idempotencyKey,
      payload: dto.payload,
    };

    return createHash('sha256')
      .update(JSON.stringify(canonical))
      .digest('hex');
  }

  private assertSameRequest(
    notification: NotificationWithDeliveries,
    requestHash: string,
  ): void {
    const storedHash = (notification as { idempotencyRequestHash?: string | null })
      .idempotencyRequestHash;

    if (storedHash && storedHash !== requestHash) {
      throw new ConflictException({
        code: ErrorCode.IdempotencyKeyMismatch,
        message: 'Idempotency key was reused with a different request payload',
        details: { notificationId: notification.id },
      });
    }
  }

  private notificationNotFound(id: string): NotFoundException {
    return new NotFoundException({
      code: ErrorCode.NotificationNotFound,
      message: `Notification ${id} was not found`,
    });
  }

  private prismaErrorCode(error: unknown): string | undefined {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof (error as { code: unknown }).code === 'string'
    ) {
      return (error as { code: string }).code;
    }

    return undefined;
  }
}
