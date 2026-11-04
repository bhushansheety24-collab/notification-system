import {
  Injectable,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { type Job, Worker } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { NotificationJobData } from '../jobs/notification-job.js';
import { RedisConnectionFactory } from '../redis/redis-connection.factory.js';
import { NotificationJobProcessor } from './notification-job.processor.js';

/**
 * BullMQ worker lifecycle.
 *
 * The API process never instantiates this class. A separate worker process
 * (see `src/worker.ts`) owns consumption, concurrency and graceful draining.
 */
@Injectable()
export class NotificationWorkerService
  implements OnModuleInit, OnApplicationShutdown
{
  private worker?: Worker<NotificationJobData, void>;

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
    private readonly redisConnections: RedisConnectionFactory,
    private readonly processor: NotificationJobProcessor,
  ) {}

  async onModuleInit(): Promise<void> {
    const worker = new Worker<NotificationJobData, void>(
      this.config.notificationQueueName,
      (job) => this.processor.process(job),
      {
        connection: this.redisConnections.create('notifyx-worker', {
          maxRetriesPerRequest: null,
        }),
        prefix: this.config.redisKeyPrefix,
        concurrency: this.config.notificationWorkerConcurrency,
      },
    );

    worker.on('completed', (job: Job<NotificationJobData, void>) => {
      this.logger.log({
        event: 'queue.job.completed',
        jobId: job.id ?? 'unknown',
        notificationId: job.data.notificationId,
        channel: job.data.channel,
        attemptsMade: job.attemptsMade,
      });
    });

    worker.on(
      'failed',
      (
        job: Job<NotificationJobData, void> | undefined,
        error: Error,
      ) => {
        this.logger.error({
          event: 'queue.job.failed',
          jobId: job?.id ?? 'unknown',
          notificationId: job?.data.notificationId,
          channel: job?.data.channel,
          attemptsMade: job?.attemptsMade,
          error: { name: error.name, message: error.message },
        });
      },
    );

    worker.on('error', (error: Error) => {
      this.logger.error({
        event: 'queue.worker.error',
        queue: this.config.notificationQueueName,
        error: { name: error.name, message: error.message },
      });
    });

    worker.on('stalled', (jobId: string) => {
      this.logger.warn({
        event: 'queue.job.stalled',
        jobId,
        queue: this.config.notificationQueueName,
      });
    });

    // Assign before the readiness wait so an early shutdown can still close the
    // Redis connection instead of leaking it.
    this.worker = worker;

    let readyTimeout: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        worker.waitUntilReady(),
        new Promise<never>((_, reject) => {
          readyTimeout = setTimeout(() => {
            reject(
              new Error(
                `Redis did not become ready within ${this.config.redisConnectTimeoutMs}ms`,
              ),
            );
          }, this.config.redisConnectTimeoutMs);
        }),
      ]);
    } catch (error) {
      await worker.close().catch(() => undefined);

      if (this.worker === worker) {
        this.worker = undefined;
      }

      throw new Error(
        'Redis is not reachable for the notification worker. Check REDIS_URL and that Redis is running.',
        { cause: error },
      );
    } finally {
      if (readyTimeout) {
        clearTimeout(readyTimeout);
      }
    }

    if (this.worker !== worker) {
      // Shutdown won the race with startup.
      return;
    }

    this.logger.log({
      event: 'queue.worker.started',
      queue: this.config.notificationQueueName,
      prefix: this.config.redisKeyPrefix,
      concurrency: this.config.notificationWorkerConcurrency,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.worker) {
      return;
    }

    const worker = this.worker;
    this.worker = undefined;

    this.logger.log({
      event: 'queue.worker.stopping',
      queue: this.config.notificationQueueName,
    });

    // `close()` stops fetching, waits for active jobs to finish and then closes
    // the Redis connection. A forced close would abandon in-flight deliveries.
    await worker.close();

    this.logger.log({
      event: 'queue.worker.stopped',
      queue: this.config.notificationQueueName,
    });
  }
}
