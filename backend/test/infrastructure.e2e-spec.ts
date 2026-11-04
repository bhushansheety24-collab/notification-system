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

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = randomUUID();
const QUEUE_NAME = `notifications-infra-${RUN_ID}`;
const KEY_PREFIX = `notifyx-infra-${RUN_ID}`;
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
  provider: 'infra-test',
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
    idempotencyKey: `infra-${randomUUID()}`,
    payload: { orderId: '123' },
    ...overrides,
  };
}

async function waitFor<T>(
  description: string,
  predicate: () => Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) {
      return value;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error(`Timed out waiting for ${description}`);
}

describe.skipIf(process.env.RUN_INFRA_TESTS !== '1')(
  'NotifyX real infrastructure (PostgreSQL + Redis + BullMQ)',
  () => {
    let apiApp: INestApplication<App>;
    let workerApp: INestApplication;
    let adminQueue: Queue;
    let prisma: PrismaService;
    let workerClosed = false;

    beforeAll(async () => {
      process.env.REDIS_URL = REDIS_URL;
      process.env.REDIS_KEY_PREFIX = KEY_PREFIX;
      process.env.NOTIFICATION_QUEUE_NAME = QUEUE_NAME;
      process.env.NOTIFICATION_JOB_ATTEMPTS = '3';
      process.env.NOTIFICATION_JOB_BACKOFF_MS = '10';
      process.env.NOTIFICATION_WORKER_CONCURRENCY = '2';

      const { AppModule } = await import('./../src/app.module.js');
      const { NotificationWorkerModule } = await import(
        './../src/modules/queue/notification-worker.module.js'
      );

      const apiModule: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(AppLogger)
        .useValue(silentLogger)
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
        .overrideProvider(CHANNEL_DELIVERY_HANDLER)
        .useValue(handler)
        .compile();

      workerApp = workerModule.createNestApplication();
      workerApp.useLogger(false);
      await workerApp.init();

      prisma = apiApp.get(PrismaService);

      // Real infrastructure tests need a tenant user. Upsert is idempotent and
      // does not delete or reset any existing data.
      await prisma.user.upsert({
        where: { id: USER_ID },
        update: {},
        create: {
          id: USER_ID,
          name: 'Infrastructure Test User',
          email: `infra-${RUN_ID}@example.com`,
        },
      });

      adminQueue = new Queue(QUEUE_NAME, {
        connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }),
        prefix: KEY_PREFIX,
      });
      await adminQueue.waitUntilReady();
    });

    afterAll(async () => {
      if (!workerClosed && workerApp) {
        await workerApp.close();
        workerClosed = true;
      }

      if (apiApp) {
        await apiApp.close();
      }

      if (adminQueue) {
        await adminQueue.obliterate({ force: true }).catch(() => undefined);
        await adminQueue.close();
      }
    });

    beforeEach(() => {
      handler.failuresRemaining = 0;
    });

    function post(payload: Record<string, unknown>) {
      return request(apiApp.getHttpServer())
        .post('/api/v1/notifications')
        .send(payload);
    }

    async function findNotification(id: string) {
      return prisma.notification.findUnique({
        where: { id },
        include: { deliveries: { orderBy: { channel: 'asc' } } },
      });
    }

    async function findDelivery(notificationId: string, channel: NotificationChannel) {
      const notification = await findNotification(notificationId);
      return notification?.deliveries.find((delivery) => delivery.channel === channel);
    }

    async function waitForDeliveryStatus(
      notificationId: string,
      channel: NotificationChannel,
      status: NotificationStatus,
    ) {
      return waitFor(`delivery ${channel} to become ${status}`, async () => {
        const delivery = await findDelivery(notificationId, channel);
        return delivery?.status === status ? delivery : undefined;
      });
    }

    async function waitForAttempts(deliveryId: string, count: number) {
      return waitFor(`delivery ${deliveryId} to have ${count} attempts`, async () => {
        const attempts = await prisma.notificationAttempt.findMany({
          where: { deliveryId },
          orderBy: { attemptNumber: 'asc' },
        });

        return attempts.length >= count ? attempts : undefined;
      });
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

      return jobs.filter((job) => job.id?.startsWith(`${notificationId}_`));
    }

    it('creates a real PostgreSQL notification and processes both channels', async () => {
      const response = await post(createPayload()).expect(202);
      const notificationId = response.body.data.id as string;

      const emailDelivery = await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      await waitForDeliveryStatus(
        notificationId,
        NotificationChannel.SMS,
        NotificationStatus.SENT,
      );

      const notification = await waitFor(
        'notification to become SENT',
        async () => {
          const current = await findNotification(notificationId);
          return current?.status === NotificationStatus.SENT ? current : undefined;
        },
      );

      expect(notification.status).toBe(NotificationStatus.SENT);
      expect(notification.deliveries).toHaveLength(2);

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

      const attempts = await prisma.notificationAttempt.findMany({
        where: { deliveryId: emailDelivery.id },
      });
      expect(attempts).toHaveLength(1);
      expect(attempts[0].status).toBe(AttemptStatus.SUCCESS);
    });

    it('returns the original notification for a duplicate idempotency key', async () => {
      const payload = createPayload();
      const first = await post(payload).expect(202);
      const second = await post(payload).expect(200);

      const firstId = first.body.data.id as string;
      const secondId = second.body.data.id as string;

      expect(second.body.meta).toMatchObject({ duplicate: true });
      expect(secondId).toBe(firstId);

      await waitForDeliveryStatus(
        firstId,
        NotificationChannel.EMAIL,
        NotificationStatus.SENT,
      );
      await waitForDeliveryStatus(
        firstId,
        NotificationChannel.SMS,
        NotificationStatus.SENT,
      );

      const jobs = await jobsForNotification(firstId);
      expect(jobs).toHaveLength(2);
    });

    it('retries an automatic provider failure and records both attempts', async () => {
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

      expect(attempts.map((attempt) => attempt.status)).toEqual([
        AttemptStatus.FAILED,
        AttemptStatus.SUCCESS,
      ]);

      const notification = await findNotification(notificationId);
      expect(notification?.status).toBe(NotificationStatus.SENT);
    });

    it('manually retries a failed job without creating a duplicate', async () => {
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

      expect(attempts.map((attempt) => attempt.status)).toEqual([
        AttemptStatus.FAILED,
        AttemptStatus.FAILED,
        AttemptStatus.FAILED,
        AttemptStatus.SUCCESS,
      ]);

      const jobs = await jobsForNotification(notificationId);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(`${notificationId}_EMAIL`);
    });

    it('shuts the worker down gracefully', async () => {
      const startedAt = Date.now();
      await workerApp.close();
      workerClosed = true;

      expect(Date.now() - startedAt).toBeLessThan(10_000);
    });
  },
);
