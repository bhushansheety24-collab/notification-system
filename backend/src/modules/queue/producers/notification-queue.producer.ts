import {
  Injectable,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type JobState, type JobsOptions, Queue } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import {
  notificationJobId,
  type NotificationJobData,
} from '../jobs/notification-job.js';
import { NOTIFICATION_JOB_NAME } from '../queue.constants.js';
import { NotificationQueueFactory } from '../queue.factory.js';
import type {
  DeliveryQueueSource,
  NotificationQueueSource,
  RetryDeliveryResult,
} from '../queue.types.js';

/**
 * API-side queue producer.
 *
 * Responsibilities stop at "durably handed to Redis". It never waits for a
 * worker, never calls a provider and never mutates notification state — the
 * service owns the PostgreSQL lifecycle.
 */
@Injectable()
export class NotificationQueueProducer implements OnApplicationShutdown {
  private queue?: Queue<NotificationJobData>;

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
    private readonly queueFactory: NotificationQueueFactory,
  ) {}

  async enqueueNotification(
    notification: NotificationQueueSource,
    deliveries: readonly DeliveryQueueSource[],
    correlationId?: string,
  ): Promise<void> {
    if (deliveries.length === 0) {
      return;
    }

    const queue = this.getQueue();
    const jobs = deliveries.map((delivery) => ({
      name: NOTIFICATION_JOB_NAME,
      data: this.toJobData(notification, delivery, correlationId),
      opts: this.jobOptions(
        notificationJobId(notification.id, delivery.channel),
      ),
    }));

    const added = await queue.addBulk(jobs);

    this.logger.log({
      event: 'queue.jobs.enqueued',
      notificationId: notification.id,
      channels: deliveries.map((delivery) => delivery.channel),
      jobIds: added.map((job) => job.id),
    });
  }

  /**
   * Re-activates the existing failed/completed BullMQ job for each delivery.
   *
   * Reusing the stable job id preserves the job history and prevents a second
   * job from existing for the same notification/channel pair. If Redis lost the
   * job, a new one is created with the same id.
   */
  async retryNotification(
    notification: NotificationQueueSource,
    deliveries: readonly DeliveryQueueSource[],
    correlationId?: string,
  ): Promise<RetryDeliveryResult[]> {
    if (deliveries.length === 0) {
      return [];
    }

    const queue = this.getQueue();
    const results: RetryDeliveryResult[] = [];

    for (const delivery of deliveries) {
      const jobId = notificationJobId(notification.id, delivery.channel);
      const job = await queue.getJob(jobId);

      if (!job) {
        await queue.add(
          NOTIFICATION_JOB_NAME,
          this.toJobData(notification, delivery, correlationId),
          this.jobOptions(jobId),
        );
        results.push({ channel: delivery.channel, outcome: 'created' });
        continue;
      }

      const state = await job.getState();

      if (state === 'failed' || state === 'completed') {
        await job.retry(state, {
          resetAttemptsMade: true,
          resetAttemptsStarted: true,
        });
        results.push({ channel: delivery.channel, outcome: 'retried' });
        continue;
      }

      if (
        state === 'waiting' ||
        state === 'active' ||
        state === 'delayed' ||
        state === 'prioritized' ||
        state === 'waiting-children'
      ) {
        // Already in flight; do not enqueue a duplicate. The caller must not
        // mark this delivery QUEUED: an active job may be about to fail and
        // overwrite it, or about to succeed.
        results.push({ channel: delivery.channel, outcome: 'in-flight' });
        continue;
      }

      // An unknown state means BullMQ cannot confirm where the job is. Failing
      // the request keeps the delivery FAILED instead of marking it QUEUED
      // without a runnable job.
      throw new Error(
        `Cannot retry notification job ${jobId} in state "${state}"`,
      );
    }

    this.logger.log({
      event: 'queue.jobs.retried',
      notificationId: notification.id,
      results,
    });

    return results;
  }

  /**
   * Diagnostic helper for tests/operators. The public API does not expose queue
   * internals yet; PostgreSQL delivery state remains the source of truth.
   */
  async getJobState(
    notificationId: string,
    channel: DeliveryQueueSource['channel'],
  ): Promise<JobState | 'unknown' | 'missing'> {
    const job = await this.getQueue().getJob(
      notificationJobId(notificationId, channel),
    );

    return job ? job.getState() : 'missing';
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.queue) {
      return;
    }

    await this.queue.close();
    this.queue = undefined;

    this.logger.log({
      event: 'queue.closed',
      queue: this.config.notificationQueueName,
    });
  }

  private getQueue(): Queue<NotificationJobData> {
    if (!this.queue) {
      this.queue = this.queueFactory.create();
    }

    return this.queue;
  }

  private toJobData(
    notification: NotificationQueueSource,
    delivery: DeliveryQueueSource,
    correlationId?: string,
  ): NotificationJobData {
    return {
      notificationId: notification.id,
      deliveryId: delivery.id,
      userId: notification.userId,
      channel: delivery.channel,
      eventType: notification.eventType,
      priority: notification.priority,
      ...(correlationId ? { correlationId } : {}),
      enqueuedAt: new Date().toISOString(),
    };
  }

  private jobOptions(jobId: string): JobsOptions {
    return {
      jobId,
      attempts: this.config.notificationJobAttempts,
      backoff: {
        type: 'exponential',
        delay: this.config.notificationJobBackoffMs,
        jitter: this.config.notificationJobBackoffJitter ?? 0,
      },
      // Completed jobs are kept briefly so a duplicate request can observe the
      // existing stable id. Failed jobs are never silently discarded.
      removeOnComplete: { age: 3_600, count: 1_000 },
      removeOnFail: false,
    };
  }
}
