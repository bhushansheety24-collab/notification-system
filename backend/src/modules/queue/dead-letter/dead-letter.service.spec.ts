import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import {
  NotificationChannel,
  NotificationStatus,
} from '../../notifications/notifications.enums.js';
import type { NotificationQueueProducer } from '../producers/notification-queue.producer.js';
import type { RedisConnectionFactory } from '../redis/redis-connection.factory.js';
import { FakePrisma } from '../../../../test/support/fake-prisma.js';
import { DeadLetterService } from './dead-letter.service.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

const USER_ID = '11111111-1111-4111-8111-111111111111';

function createHarness() {
  const prisma = new FakePrisma();
  prisma.seedUser(USER_ID);

  const notification = prisma.seedNotification({
    userId: USER_ID,
    idempotencyKey: `test-${Math.random()}`,
    eventType: 'ORDER_CONFIRMED',
    status: NotificationStatus.FAILED,
    payload: { orderId: '123' },
    channels: [
      {
        channel: NotificationChannel.EMAIL,
        status: NotificationStatus.FAILED,
      },
    ],
  });

  const delivery = prisma.deliveries.find(
    (candidate) => candidate.notificationId === notification.id,
  )!;

  const queue = {
    add: jest.fn<AnyFn>().mockResolvedValue({ id: 'dlq-job' }),
    close: jest.fn<AnyFn>().mockResolvedValue(undefined),
    on: jest.fn<AnyFn>(),
  };

  const redisConnections = {
    create: jest.fn<AnyFn>(() => queue),
  } as unknown as RedisConnectionFactory;

  const queueProducer = {
    retryNotification: jest.fn<AnyFn>().mockResolvedValue([
      { channel: NotificationChannel.EMAIL, outcome: 'retried' },
    ]),
  } as unknown as NotificationQueueProducer;

  const config = {
    deadLetterQueueName: 'notifications-dlq-test',
    redisKeyPrefix: 'notifyx-test',
    notificationQueueName: 'notifications-test',
  } as unknown as AppConfigService;

  const logger = {
    log: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    debug: jest.fn<AnyFn>(),
    verbose: jest.fn<AnyFn>(),
    fatal: jest.fn<AnyFn>(),
  } as unknown as AppLogger;

  const service = new DeadLetterService(
    prisma as never,
    config,
    logger,
    redisConnections,
    queueProducer,
  );

  (service as unknown as { getQueue: () => typeof queue }).getQueue = () =>
    queue as never;

  return {
    service,
    prisma,
    notification,
    delivery,
    queue,
    queueProducer,
    logger,
  };
}

describe('DeadLetterService', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  it('records a durable dead letter and best-effort copies it to Redis', async () => {
    const { service, prisma, delivery, queue } = harness;

    const record = await service.record(
      { id: 'job-1', attemptsMade: 2 },
      {
        id: delivery.id,
        notificationId: delivery.notificationId,
        channel: delivery.channel,
      },
      new Error('provider timeout'),
    );

    expect(prisma.deadLetterJobs).toHaveLength(1);
    expect(record.attemptsMade).toBe(3);
    expect(record.errorName).toBe('Error');
    expect(record.errorMessage).toBe('provider timeout');
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'notification.dead-letter',
      expect.objectContaining({
        deadLetterId: record.id,
        notificationId: delivery.notificationId,
        deliveryId: delivery.id,
      }),
      expect.objectContaining({
        jobId: `deadletter_${record.id}`,
        removeOnFail: false,
      }),
    );
  });

  it('lists and fetches dead letters', async () => {
    const { service, delivery } = harness;

    const record = await service.record(
      { id: 'job-1', attemptsMade: 0 },
      {
        id: delivery.id,
        notificationId: delivery.notificationId,
        channel: delivery.channel,
      },
      new Error('permanent failure'),
    );

    const list = await service.list({ limit: 10 } as never);
    expect(list.data).toHaveLength(1);
    expect(list.data[0].id).toBe(record.id);

    const fetched = await service.getById(record.id);
    expect(fetched.id).toBe(record.id);
    const getById = (id: string) => service.getById(id);
    await expect(getById('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('replays a failed delivery and marks the dead letter replayed', async () => {
    const { service, prisma, notification, delivery, queueProducer } = harness;

    const record = await service.record(
      { id: 'job-1', attemptsMade: 1 },
      {
        id: delivery.id,
        notificationId: notification.id,
        channel: delivery.channel,
      },
      new Error('provider timeout'),
    );

    const result = await service.replay(record.id, 'request-1');

    expect(result.outcome).toBe('retried');
    expect((queueProducer.retryNotification as any).mock.calls).toHaveLength(1);
    let replayedStatus: NotificationStatus | undefined;
    for (const candidate of prisma.deliveries) {
      if (candidate.id === delivery.id) {
        replayedStatus = candidate.status;
      }
    }
    expect(replayedStatus).toBe(NotificationStatus.QUEUED);
    let replayedAt: Date | null = null;
    for (const candidate of prisma.deadLetterJobs) {
      if (candidate.id === record.id) {
        replayedAt = candidate.replayedAt;
      }
    }
    expect(replayedAt).not.toBeNull();
    expect(
      prisma.notifications.find(
        (candidate) => candidate.id === notification.id,
      )?.status,
    ).toBe(NotificationStatus.QUEUED);
  });

  it('rejects replaying the same dead letter twice', async () => {
    const { service, delivery, notification } = harness;

    const record = await service.record(
      { id: 'job-1', attemptsMade: 1 },
      {
        id: delivery.id,
        notificationId: notification.id,
        channel: delivery.channel,
      },
      new Error('provider timeout'),
    );

    await service.replay(record.id);

    await expect(service.replay(record.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rejects replay when the delivery is no longer FAILED', async () => {
    const { service, prisma, delivery, notification } = harness;

    const record = await service.record(
      { id: 'job-1', attemptsMade: 1 },
      {
        id: delivery.id,
        notificationId: notification.id,
        channel: delivery.channel,
      },
      new Error('provider timeout'),
    );

    const deliveryRow = prisma.deliveries.find(
      (candidate) => candidate.id === delivery.id,
    )!;
    deliveryRow.status = NotificationStatus.SENT;

    await expect(service.replay(record.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});

describe('DeadLetterService (failure paths)', () => {
  let harness: ReturnType<typeof createHarness>;

  const recordFor = (h: ReturnType<typeof createHarness>, error: unknown) =>
    h.service.record(
      { id: 'job-1', attemptsMade: 2 },
      {
        id: h.delivery.id,
        notificationId: h.notification.id,
        channel: h.delivery.channel,
      },
      error,
    );

  const deliveryStatus = () =>
    harness.prisma.deliveries.find((row) => row.id === harness.delivery.id)
      ?.status;

  beforeEach(() => {
    harness = createHarness();
  });

  it('keeps the PostgreSQL record when the Redis copy fails', async () => {
    harness.queue.add.mockRejectedValue(new Error('ECONNREFUSED'));

    const record = await recordFor(harness, new Error('provider timeout'));

    expect(harness.prisma.deadLetterJobs).toHaveLength(1);
    expect(record.errorMessage).toBe('provider timeout');
    expect(harness.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'dead-letter.queue.enqueue.failed' }),
    );
  });

  it('truncates very long provider error messages', async () => {
    const record = await recordFor(harness, new Error('x'.repeat(5_000)));

    expect(record.errorMessage).toHaveLength(1_000);
  });

  it('returns 404 when replaying an unknown dead letter', async () => {
    await expect(harness.service.replay('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects a replay while the delivery job is still in flight', async () => {
    const record = await recordFor(harness, new Error('provider timeout'));
    jest
      .mocked(harness.queueProducer.retryNotification)
      .mockResolvedValue([
        { channel: harness.delivery.channel, outcome: 'in-flight' },
      ]);

    await expect(harness.service.replay(record.id)).rejects.toBeInstanceOf(
      ConflictException,
    );

    // Nothing was claimed: the operator can try again later.
    expect(harness.prisma.deadLetterJobs[0].replayedAt).toBeNull();
    expect(deliveryStatus()).toBe(NotificationStatus.FAILED);
  });

  it('returns 503 and leaves state untouched when Redis is unavailable', async () => {
    const record = await recordFor(harness, new Error('provider timeout'));
    jest
      .mocked(harness.queueProducer.retryNotification)
      .mockRejectedValue(new Error('Redis connection lost'));

    await expect(harness.service.replay(record.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    expect(harness.prisma.deadLetterJobs[0].replayedAt).toBeNull();
    expect(deliveryStatus()).toBe(NotificationStatus.FAILED);
  });

  it('recreates the job when Redis no longer has it', async () => {
    const record = await recordFor(harness, new Error('provider timeout'));
    jest
      .mocked(harness.queueProducer.retryNotification)
      .mockResolvedValue([
        { channel: harness.delivery.channel, outcome: 'created' },
      ]);

    const result = await harness.service.replay(record.id, 'corr-1');

    expect(result.outcome).toBe('created');
    expect(harness.queueProducer.retryNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: harness.notification.id }),
      [expect.objectContaining({ id: harness.delivery.id })],
      'corr-1',
    );
  });

  it('claims earlier unresolved dead letters for the same delivery on replay', async () => {
    const older = await recordFor(harness, new Error('first failure'));
    const newer = await recordFor(harness, new Error('second failure'));

    await harness.service.replay(newer.id);

    // Both rows are marked replayed, so the older one cannot re-enqueue the
    // same delivery a second time.
    await expect(harness.service.replay(older.id)).rejects.toBeInstanceOf(
      ConflictException,
    );

    const unresolved = await harness.service.list({ replayed: false } as never);
    expect(unresolved.data).toHaveLength(0);
  });

  it('paginates the dead-letter list with a cursor', async () => {
    for (let index = 0; index < 3; index += 1) {
      await recordFor(harness, new Error(`failure ${index}`));
    }

    const first = await harness.service.list({ limit: 2 } as never);
    expect(first.data).toHaveLength(2);
    expect(first.meta).toMatchObject({ limit: 2, hasMore: true });

    const second = await harness.service.list({
      limit: 2,
      cursor: first.meta.nextCursor,
    } as never);
    expect(second.data).toHaveLength(1);
    expect(second.meta).toMatchObject({ hasMore: false, nextCursor: null });
  });
});
