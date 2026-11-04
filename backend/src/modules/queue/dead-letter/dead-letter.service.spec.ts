import { ConflictException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    add: vi.fn().mockResolvedValue({ id: 'dlq-job' }),
    close: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
  };

  const redisConnections = {
    create: vi.fn(() => queue),
  } as unknown as RedisConnectionFactory;

  const queueProducer = {
    retryNotification: vi.fn().mockResolvedValue([
      { channel: NotificationChannel.EMAIL, outcome: 'retried' },
    ]),
  } as unknown as NotificationQueueProducer;

  const config = {
    deadLetterQueueName: 'notifications-dlq-test',
    redisKeyPrefix: 'notifyx-test',
    notificationQueueName: 'notifications-test',
  } as unknown as AppConfigService;

  const logger = {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    fatal: vi.fn(),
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
    expect(queue.add).toHaveBeenCalledOnce();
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
