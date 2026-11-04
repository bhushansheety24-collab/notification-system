import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  describeDeliveryError,
  isPermanentDeliveryFailure,
} from '../../../common/errors/delivery-error-classifier.js';
import { ErrorCode } from '../../../common/errors/error-code.js';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  DeadLetterJob,
  Prisma,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import { deriveNotificationStatus } from '../../notifications/notification-status.js';
import {
  NotificationStatus,
  type NotificationChannel,
} from '../../notifications/notifications.enums.js';
import { NotificationQueueProducer } from '../producers/notification-queue.producer.js';
import { DEAD_LETTER_JOB_NAME } from '../queue.constants.js';
import { RedisConnectionFactory } from '../redis/redis-connection.factory.js';
import type { ListDeadLettersQueryDto } from './dto/list-dead-letters-query.dto.js';
import type {
  DeadLetterQueueJobData,
  DeadLetterReplayResponse,
  DeadLetterResponse,
} from './dead-letter.types.js';

const DEFAULT_LIMIT = 20;

type DeliveryReference = {
  id: string;
  notificationId: string;
  channel: NotificationChannel;
};

/**
 * Durable dead-letter store and replay workflow.
 *
 * PostgreSQL is the source of truth: a row is written before the best-effort
 * Redis copy so an unavailable Redis or a later queue cleanup cannot lose the
 * failure record. Replay reuses the stable notification job id and only
 * re-queues deliveries that are still `FAILED`.
 */
@Injectable()
export class DeadLetterService implements OnApplicationShutdown {
  private queue?: Queue<DeadLetterQueueJobData>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
    private readonly redisConnections: RedisConnectionFactory,
    private readonly queueProducer: NotificationQueueProducer,
  ) {}

  async record(
    job: { id?: string | undefined; attemptsMade: number },
    delivery: DeliveryReference,
    error: unknown,
  ): Promise<DeadLetterJob> {
    const details = describeDeliveryError(error);
    const failedAt = new Date();

    const record = await this.prisma.deadLetterJob.create({
      data: {
        notificationId: delivery.notificationId,
        deliveryId: delivery.id,
        channel: delivery.channel,
        jobId: job.id ?? null,
        attemptsMade: job.attemptsMade + 1,
        errorName: details.name,
        errorMessage: details.message.slice(0, 1_000),
        failedAt,
      },
    });

    try {
      await this.getQueue().add(
        DEAD_LETTER_JOB_NAME,
        {
          deadLetterId: record.id,
          notificationId: record.notificationId,
          deliveryId: record.deliveryId,
          channel: record.channel,
          jobId: record.jobId,
          attemptsMade: record.attemptsMade,
          errorName: record.errorName,
          errorMessage: record.errorMessage,
          failedAt: record.failedAt.toISOString(),
        },
        {
          // The database row already de-duplicates by its own id. The queue id
          // only keeps the Redis copy inspectable.
          jobId: `deadletter_${record.id}`,
          attempts: 1,
          removeOnComplete: { age: 7 * 24 * 3_600, count: 10_000 },
          removeOnFail: false,
        },
      );
    } catch (queueError) {
      // Redis is disposable transport. A failed copy must not hide the original
      // provider error or the durable PostgreSQL record.
      this.logger.error({
        event: 'dead-letter.queue.enqueue.failed',
        deadLetterId: record.id,
        notificationId: record.notificationId,
        deliveryId: record.deliveryId,
        channel: record.channel,
        error: this.describeError(queueError),
      });
    }

    this.logger.warn({
      event: 'queue.job.dead-lettered',
      deadLetterId: record.id,
      notificationId: record.notificationId,
      deliveryId: record.deliveryId,
      channel: record.channel,
      jobId: record.jobId,
      attemptsMade: record.attemptsMade,
      permanent: isPermanentDeliveryFailure(error),
      error: {
        name: details.name,
        message: details.message,
        retryable: details.retryable,
        ...(details.statusCode !== undefined
          ? { statusCode: details.statusCode }
          : {}),
      },
    });

    return record;
  }

  async list(
    query: ListDeadLettersQueryDto,
  ): Promise<{
    data: DeadLetterResponse[];
    meta: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  }> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const where: Prisma.DeadLetterJobWhereInput = {
      ...(query.notificationId
        ? { notificationId: query.notificationId }
        : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.replayed === true
        ? { replayedAt: { not: null } }
        : query.replayed === false
          ? { replayedAt: null }
          : {}),
    };

    const rows = await this.prisma.deadLetterJob.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    return {
      data: page.map((row) => this.toResponse(row)),
      meta: {
        limit,
        hasMore,
        nextCursor: hasMore ? page[page.length - 1].id : null,
      },
    };
  }

  async getById(id: string): Promise<DeadLetterResponse> {
    const record = await this.prisma.deadLetterJob.findUnique({
      where: { id },
    });

    if (!record) {
      throw this.notFound(id);
    }

    return this.toResponse(record);
  }

  /**
   * Replays one dead-letter record.
   *
   * The delivery must still be `FAILED`; a delivery that is already `QUEUED`,
   * `PROCESSING`, `SENT` or `DELIVERED` is rejected so an operator cannot
   * overwrite a newer outcome. BullMQ's stable job id preserves the original
   * job history and prevents a second job from being created.
   */
  async replay(
    id: string,
    correlationId?: string,
  ): Promise<DeadLetterReplayResponse> {
    const record = await this.prisma.deadLetterJob.findUnique({
      where: { id },
    });

    if (!record) {
      throw this.notFound(id);
    }

    if (record.replayedAt) {
      throw new ConflictException({
        code: ErrorCode.DeadLetterAlreadyReplayed,
        message: `Dead letter ${id} has already been replayed`,
        details: { replayedAt: record.replayedAt.toISOString() },
      });
    }

    const notification = await this.prisma.notification.findUnique({
      where: { id: record.notificationId },
      include: { deliveries: true },
    });

    if (!notification) {
      throw new ConflictException({
        code: ErrorCode.DeadLetterNotReplayable,
        message: 'The source notification no longer exists',
        details: { notificationId: record.notificationId },
      });
    }

    const delivery = notification.deliveries.find(
      (candidate) => candidate.id === record.deliveryId,
    );

    if (!delivery) {
      throw new ConflictException({
        code: ErrorCode.DeadLetterNotReplayable,
        message: 'The source delivery no longer exists',
        details: { deliveryId: record.deliveryId },
      });
    }

    if (delivery.status !== NotificationStatus.FAILED) {
      throw new ConflictException({
        code: ErrorCode.DeadLetterNotReplayable,
        message: 'Only a FAILED delivery can be replayed',
        details: {
          deliveryId: delivery.id,
          channel: delivery.channel,
          status: delivery.status,
        },
      });
    }

    let outcome: 'retried' | 'created';

    try {
      const outcomes = await this.queueProducer.retryNotification(
        notification,
        [delivery],
        correlationId,
      );
      const result = outcomes[0];

      if (!result || result.outcome === 'in-flight') {
        throw new ConflictException({
          code: ErrorCode.DeliveryRetryInProgress,
          message: 'Delivery replay is already in progress',
          details: { deliveryId: delivery.id, channel: delivery.channel },
        });
      }

      outcome = result.outcome;
    } catch (error) {
      if (error instanceof ConflictException) {
        throw error;
      }

      this.logger.error({
        event: 'dead-letter.replay.enqueue.failed',
        deadLetterId: record.id,
        notificationId: record.notificationId,
        deliveryId: record.deliveryId,
        channel: record.channel,
        error: this.describeError(error),
      });

      throw new ServiceUnavailableException({
        code: ErrorCode.QueueUnavailable,
        message: 'Dead letter could not be queued for replay',
        details: { deadLetterId: record.id },
      });
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const now = new Date();

        // Claim this record and any earlier unresolved records for the same
        // delivery. A concurrent replay therefore cannot enqueue the same
        // delivery twice.
        await tx.deadLetterJob.updateMany({
          where: { deliveryId: record.deliveryId, replayedAt: null },
          data: { replayedAt: now },
        });

        await tx.notificationDelivery.updateMany({
          where: {
            id: { in: [delivery.id] },
            status: NotificationStatus.FAILED,
          },
          data: { status: NotificationStatus.QUEUED },
        });

        const current = await tx.notification.findUnique({
          where: { id: record.notificationId },
          include: { deliveries: true },
        });

        if (!current) {
          throw new ConflictException({
            code: ErrorCode.DeadLetterNotReplayable,
            message: 'The source notification no longer exists',
            details: { notificationId: record.notificationId },
          });
        }

        const nextStatus = deriveNotificationStatus(current.deliveries);

        if (nextStatus !== current.status) {
          await tx.notification.updateMany({
            where: { id: current.id, status: current.status },
            data: { status: nextStatus },
          });
        }

        const updatedRecord = await tx.deadLetterJob.findUnique({
          where: { id: record.id },
        });

        return {
          deadLetter: this.toResponse(updatedRecord ?? record),
          notificationId: record.notificationId,
          deliveryId: record.deliveryId,
          channel: record.channel,
          outcome: outcome as 'retried' | 'created',
        };
      });

      this.logger.log({
        event: 'dead-letter.replayed',
        deadLetterId: record.id,
        notificationId: record.notificationId,
        deliveryId: record.deliveryId,
        channel: record.channel,
        outcome: result.outcome,
      });

      return result;
    } catch (error) {
      this.logger.error({
        event: 'dead-letter.replay.state-update.failed',
        deadLetterId: record.id,
        notificationId: record.notificationId,
        deliveryId: record.deliveryId,
        channel: record.channel,
        error: this.describeError(error),
      });

      throw error;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.queue) {
      return;
    }

    await this.queue.close();
    this.queue = undefined;

    this.logger.log({
      event: 'dead-letter.queue.closed',
      queue: this.config.deadLetterQueueName,
    });
  }

  private getQueue(): Queue<DeadLetterQueueJobData> {
    if (!this.queue) {
      const queue = new Queue<DeadLetterQueueJobData>(
        this.config.deadLetterQueueName,
        {
          connection: this.redisConnections.create('notifyx-dlq', {
            maxRetriesPerRequest: 1,
          }),
          prefix: this.config.redisKeyPrefix,
        },
      );

      queue.on('error', (error: Error) => {
        this.logger.error({
          event: 'dead-letter.queue.error',
          queue: this.config.deadLetterQueueName,
          error: { name: error.name, message: error.message },
        });
      });

      this.queue = queue;
    }

    return this.queue;
  }

  private toResponse(record: DeadLetterJob): DeadLetterResponse {
    return {
      id: record.id,
      notificationId: record.notificationId,
      deliveryId: record.deliveryId,
      channel: record.channel,
      jobId: record.jobId,
      attemptsMade: record.attemptsMade,
      error: {
        name: record.errorName,
        message: record.errorMessage,
      },
      failedAt: record.failedAt.toISOString(),
      replayedAt: record.replayedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private notFound(id: string): NotFoundException {
    return new NotFoundException({
      code: ErrorCode.DeadLetterNotFound,
      message: `Dead letter ${id} was not found`,
    });
  }

  private describeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }

    return { name: 'Error', message: String(error) };
  }
}
