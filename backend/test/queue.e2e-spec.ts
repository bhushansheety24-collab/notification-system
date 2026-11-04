import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { configureApp } from './../src/app.setup.js';
import { AppLogger } from './../src/common/logger/app.logger.js';
import { PrismaService } from './../src/infrastructure/prisma/prisma.service.js';
import {
  AttemptStatus,
  NotificationChannel,
  NotificationStatus,
} from './../src/modules/notifications/notifications.enums.js';
import { CHANNEL_DELIVERY_HANDLER } from './../src/modules/queue/queue.constants.js';
import { FakePrisma } from './support/fake-prisma.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = randomUUID();
const QUEUE_NAME = `notifications-e2e-${RUN_ID}`;
const KEY_PREFIX = `notifyx-e2e-${RUN_ID}`;
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

const silentLogger = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};

const handler = {
  provider: 'integration-test',
  failuresRemaining: 0,
  async deliver(): Promise<{ provider: string }> {
    if (handler.failuresRemaining > 0) {
      handler.failuresRemaining -= 1;
      throw new Error('simulated provider failure');
    }

    return { provider: handler.provider };
  },
};

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    userId: USER_ID,
    eventType: 'ORDER_CONFIRMED',
    channels: ['EMAIL', 'SMS'],
    priority: 'HIGH',
    idempotencyKey: `queue-${randomUUID()}`,
    payload: { orderId: '123' },
    ...overrides,
  };
}

async function waitFor<T>(
  description: string,
  predicate: () => T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = predicate();

    if (value) {
      return value;
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`Timed out waiting for ${description}`);
}

describe.skipIf(process.env.RUN_REDIS_TESTS !== '1')(
  'Notification queue integration (e2e, Redis required)',
  () => {
    let apiApp: INestApplication<App>;
    let workerApp: INestApplication;
    let adminQueue: Queue;
    const fakePrisma = new FakePrisma();

    beforeAll(async () => {
      process.env.REDIS_URL = REDIS_URL;
      process.env.REDIS_KEY_PREFIX = KEY_PREFIX;
      process.env.NOTIFICATION_QUEUE_NAME = QUEUE_NAME;
      process.env.NOTIFICATION_JOB_ATTEMPTS = '3';
      process.env.NOTIFICATION_JOB_BACKOFF_MS = '10';
      process.env.NOTIFICATION_WORKER_CONCURRENCY = '2';

      // ConfigModule reads and validates the environment when the module is
      // imported, so the modules are loaded after the test overrides above.
      const { AppModule } = await import('./../src/app.module.js');
      const { NotificationWorkerModule } = await import(
        './../src/modules/queue/notification-worker.module.js'
      );

      const apiModule: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(AppLogger)
        .useValue(silentLogger)
        .overrideProvider(PrismaService)
        .useValue(fakePrisma)
        .compile();

      apiApp = apiModule.createNestApplication();
      apiApp.useLogger(false);
      configureApp(apiApp);
      await apiApp.init();

      const workerModule: TestingModule = await Test.createTestingModule({
        imports: [NotificationWorkerModule],
      })
        .overrideProvider(AppLogger)
        .useValue(silentLogger)
        .overrideProvider(PrismaService)
        .useValue(fakePrisma)
        .overrideProvider(CHANNEL_DELIVERY_HANDLER)
        .useValue(handler)
        .compile();

      workerApp = workerModule.createNestApplication();
      workerApp.useLogger(false);
      await workerApp.init();

      adminQueue = new Queue(QUEUE_NAME, {
        connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }),
        prefix: KEY_PREFIX,
      });
      await adminQueue.waitUntilReady();
    });

    beforeEach(() => {
      fakePrisma.reset();
      fakePrisma.seedUser(USER_ID);
      handler.failuresRemaining = 0;
    });

    afterAll(async () => {
      if (workerApp) {
        await workerApp.close();
      }

      if (apiApp) {
        await apiApp.close();
      }

      if (adminQueue) {
        await adminQueue.obliterate({ force: true }).catch(() => undefined);
        await adminQueue.close();
      }
    });

    function post(payload: Record<string, unknown>) {
      return request(apiApp.getHttpServer())
        .post('/api/v1/notifications')
        .send(payload);
    }

    function findDelivery(
      notificationId: string,
      channel: NotificationChannel,
    ) {
      return fakePrisma.deliveries.find(
        (delivery) =>
          delivery.notificationId === notificationId &&
          delivery.channel === channel,
      );
    }

    async function waitForDeliveryStatus(
      notificationId: string,
      channel: NotificationChannel,
      status: NotificationStatus,
    ) {
      return waitFor(`delivery ${channel} to become ${status}`, () => {
        const delivery = findDelivery(notificationId, channel);
        return delivery?.status === status ? delivery : undefined;
      });
    }

    async function waitForAttempts(deliveryId: string, count: number) {
      return waitFor(`delivery ${deliveryId} to have ${count} attempts`, () => {
        const attempts = fakePrisma.attempts.filter(
          (attempt) => attempt.deliveryId === deliveryId,
        );

        return attempts.length >= count ? attempts : undefined;
      });
    }

    async function waitForJobState(jobId: string, expected: string) {
      const deadline = Date.now() + 10_000;
      let lastState: string | undefined;

      while (Date.now() < deadline) {
        const job = await adminQueue.getJob(jobId);

        if (job) {
          lastState = await job.getState();

          if (lastState === expected) {
            return job;
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error(
        `Timed out waiting for job ${jobId} to become ${expected} (last state: ${lastState ?? 'missing'})`,
      );
    }

    async function jobsForNotification(notificationId: string) {
      const jobs = await adminQueue.getJobs(
        [
          'completed',
          'failed',
          'waiting',
          'active',
          'delayed',
          'prioritized',
          'waiting-children',
        ],
        0,
        1_000,
      );

      return jobs.filter((job) =>
        job.id?.startsWith(`${notificationId}_`),
      );
    }

    it('enqueues one stable job per channel and the worker marks both SENT', async () => {
      const response = await post(createPayload()).expect(202);
      const notificationId = response.body.data.id as string;

      expect(response.body.data.status).toBe('QUEUED');
      expect(response.body.meta).toEqual({ duplicate: false });

      const emailJob = await adminQueue.getJob(`${notificationId}_EMAIL`);
      const smsJob = await adminQueue.getJob(`${notificationId}_SMS`);

      expect(emailJob).toBeDefined();
      expect(smsJob).toBeDefined();
      expect(['waiting', 'active', 'completed', 'delayed']).toContain(
        await emailJob!.getState(),
      );

      await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.SMS,
        NotificationStatus.SENT,
      );

      expect(
        fakePrisma.notifications.find(
          (notification) => notification.id === notificationId,
        )?.status,
      ).toBe(NotificationStatus.SENT);

      const attempts = await waitForAttempts(
        findDelivery(notificationId, NotificationChannel.EMAIL)!.id,
        1,
      );
      expect(attempts[0].status).toBe(AttemptStatus.SUCCESS);
    });

    it('reuses stable job ids on an idempotent replay', async () => {
      const payload = createPayload();
      const first = await post(payload).expect(202);
      const notificationId = first.body.data.id as string;

      await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.SMS,
        NotificationStatus.SENT,
      );

      const replay = await post(payload).expect(200);
      expect(replay.body.meta).toEqual({ duplicate: true });
      expect(replay.body.data.id).toBe(notificationId);

      const jobs = await jobsForNotification(notificationId);
      expect(jobs).toHaveLength(2);
      expect(
        jobs
          .map((job) => job.id)
          .sort((left, right) => String(left).localeCompare(String(right))),
      ).toEqual([
        `${notificationId}_EMAIL`,
        `${notificationId}_SMS`,
      ]);
    });

    it('retries a provider failure with backoff and records both attempts', async () => {
      handler.failuresRemaining = 1;

      const response = await post(
        createPayload({ channels: ['EMAIL'] }),
      ).expect(202);
      const notificationId = response.body.data.id as string;

      const delivery = await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      const attempts = await waitForAttempts(delivery.id, 2);

      expect(
        attempts.map((attempt) => attempt.status),
      ).toEqual([AttemptStatus.FAILED, AttemptStatus.SUCCESS]);
      expect(
        fakePrisma.notifications.find(
          (notification) => notification.id === notificationId,
        )?.status,
      ).toBe(NotificationStatus.SENT);
    });

    it('manually retries the existing failed job without creating a duplicate', async () => {
      handler.failuresRemaining = 99;

      const response = await post(
        createPayload({ channels: ['EMAIL'] }),
      ).expect(202);
      const notificationId = response.body.data.id as string;

      const failedDelivery = await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.FAILED,
      );
      await waitForAttempts(failedDelivery.id, 3);

      const jobBefore = await waitForJobState(
        `${notificationId}_EMAIL`,
        'failed',
      );
      expect(jobBefore).toBeDefined();

      handler.failuresRemaining = 0;

      const retried = await request(apiApp.getHttpServer())
        .post(`/api/v1/notifications/${notificationId}/retry`)
        .send({ channels: ['EMAIL'] })
        .expect(202);

      expect(retried.body.meta).toEqual({ retriedChannels: ['EMAIL'] });

      const sentDelivery = await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      const attempts = await waitForAttempts(sentDelivery.id, 4);

      expect(
        attempts.map((attempt) => attempt.status),
      ).toEqual([
        AttemptStatus.FAILED,
        AttemptStatus.FAILED,
        AttemptStatus.FAILED,
        AttemptStatus.SUCCESS,
      ]);

      const jobs = await jobsForNotification(notificationId);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(`${notificationId}_EMAIL`);
    });
  },
);
