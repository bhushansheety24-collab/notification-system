import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../common/logger/app.logger.js';
import type {
  NotificationAttempt,
  NotificationDelivery,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import type { NotificationQueueProducer } from '../queue/producers/notification-queue.producer.js';
import type { CreateNotificationDto } from './dto/create-notification.dto.js';
import { ListAttemptsQueryDto } from './dto/list-attempts-query.dto.js';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto.js';
import { ErrorCode } from '../../common/errors/error-code.js';
import {
  AttemptStatus,
  NotificationChannel,
  NotificationPriority,
  NotificationStatus,
} from './notifications.enums.js';
import type { NotificationWithDeliveries } from './notifications.mapper.js';
import { NotificationsService } from './notifications.service.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

const USER_ID = '11111111-1111-4111-8111-111111111111';
const NOTIFICATION_ID = '44444444-4444-4444-8444-444444444444';
const SECOND_NOTIFICATION_ID = '77777777-7777-4777-8777-777777777777';
const THIRD_NOTIFICATION_ID = '88888888-8888-4888-8888-888888888888';
const EMAIL_DELIVERY_ID = '55555555-5555-4555-8555-555555555555';
const SMS_DELIVERY_ID = '66666666-6666-4666-8666-666666666666';
const NOW = new Date('2026-01-01T00:00:00.000Z');

function delivery(
  id: string,
  channel: NotificationChannel,
  status: NotificationStatus,
): NotificationDelivery {
  return {
    id,
    notificationId: NOTIFICATION_ID,
    channel,
    status,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function notification(
  overrides: Partial<NotificationWithDeliveries> = {},
): NotificationWithDeliveries {
  return {
    id: NOTIFICATION_ID,
    userId: USER_ID,
    eventType: 'ORDER_CONFIRMED',
    status: NotificationStatus.PENDING,
    priority: NotificationPriority.HIGH,
    idempotencyKey: 'order-123',
    idempotencyRequestHash: null,
    payload: { orderId: '123' },
    createdAt: NOW,
    updatedAt: NOW,
    deliveries: [
      delivery(EMAIL_DELIVERY_ID, NotificationChannel.EMAIL, NotificationStatus.PENDING),
      delivery(SMS_DELIVERY_ID, NotificationChannel.SMS, NotificationStatus.PENDING),
    ],
    ...overrides,
  };
}

function createDto(): CreateNotificationDto {
  return {
    userId: USER_ID,
    eventType: 'ORDER_CONFIRMED',
    channels: [NotificationChannel.EMAIL, NotificationChannel.SMS],
    priority: NotificationPriority.HIGH,
    idempotencyKey: 'order-123',
    payload: { orderId: '123' },
  };
}

function createHarness() {
  const tx = {
    user: { findUnique: jest.fn<AnyFn>() },
    notification: {
      create: jest.fn<AnyFn>(),
      findUnique: jest.fn<AnyFn>(),
      update: jest.fn<AnyFn>(),
      updateMany: jest.fn<AnyFn>(),
    },
    notificationDelivery: { updateMany: jest.fn<AnyFn>() },
  };

  const prisma = {
    notification: {
      findUnique: jest.fn<AnyFn>(),
      findMany: jest.fn<AnyFn>(),
    },
    notificationAttempt: {
      findMany: jest.fn<AnyFn>(),
    },
    $transaction: jest.fn<AnyFn>(
      async (callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
    ),
  };

  const queueProducer = {
    enqueueNotification: jest.fn<AnyFn>().mockResolvedValue(undefined),
    retryNotification: jest.fn<AnyFn>().mockResolvedValue([]),
  };

  const logger = {
    log: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    debug: jest.fn<AnyFn>(),
    verbose: jest.fn<AnyFn>(),
    fatal: jest.fn<AnyFn>(),
  };

  return {
    service: new NotificationsService(
      prisma as unknown as PrismaService,
      queueProducer as unknown as NotificationQueueProducer,
      logger as unknown as AppLogger,
    ),
    prisma,
    tx,
    queueProducer,
    logger,
  };
}

describe('NotificationsService', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  it('creates one delivery per requested channel and queues them', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const queued = notification({
      status: NotificationStatus.QUEUED,
      deliveries: [
        delivery(
          EMAIL_DELIVERY_ID,
          NotificationChannel.EMAIL,
          NotificationStatus.QUEUED,
        ),
        delivery(
          SMS_DELIVERY_ID,
          NotificationChannel.SMS,
          NotificationStatus.QUEUED,
        ),
      ],
    });

    prisma.notification.findUnique.mockResolvedValue(null);
    tx.user.findUnique.mockResolvedValue({ id: USER_ID });
    tx.notification.create.mockResolvedValue(notification());
    tx.notification.findUnique
      .mockResolvedValueOnce(notification())
      .mockResolvedValueOnce(queued);
    tx.notificationDelivery.updateMany.mockResolvedValue({ count: 2 });
    tx.notification.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.create(createDto());

    expect(result.duplicate).toBe(false);
    expect(result.notification.deliveries).toHaveLength(2);
    expect(result.notification.status).toBe(NotificationStatus.QUEUED);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(queueProducer.enqueueNotification).toHaveBeenCalledTimes(1);
    expect(queueProducer.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: NOTIFICATION_ID }),
      [
        expect.objectContaining({ id: EMAIL_DELIVERY_ID }),
        expect.objectContaining({ id: SMS_DELIVERY_ID }),
      ],
      undefined,
    );
    expect(tx.user.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { id: true },
    });
    expect(tx.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: USER_ID,
          eventType: 'ORDER_CONFIRMED',
          priority: NotificationPriority.HIGH,
          idempotencyKey: 'order-123',
          deliveries: {
            create: [
              {
                channel: NotificationChannel.EMAIL,
                status: NotificationStatus.PENDING,
              },
              {
                channel: NotificationChannel.SMS,
                status: NotificationStatus.PENDING,
              },
            ],
          },
        }),
      }),
    );
    expect(tx.notificationDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: [EMAIL_DELIVERY_ID, SMS_DELIVERY_ID] },
        status: NotificationStatus.PENDING,
      },
      data: { status: NotificationStatus.QUEUED },
    });
    expect(tx.notification.updateMany).toHaveBeenCalledWith({
      where: { id: NOTIFICATION_ID, status: NotificationStatus.PENDING },
      data: { status: NotificationStatus.QUEUED },
    });
  });

  it('replays an existing notification and queues still-pending deliveries', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const existing = notification();
    const queued = notification({
      status: NotificationStatus.QUEUED,
      deliveries: [
        delivery(
          EMAIL_DELIVERY_ID,
          NotificationChannel.EMAIL,
          NotificationStatus.QUEUED,
        ),
        delivery(
          SMS_DELIVERY_ID,
          NotificationChannel.SMS,
          NotificationStatus.QUEUED,
        ),
      ],
    });

    prisma.notification.findUnique.mockResolvedValue(existing);
    tx.notification.findUnique
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(queued);
    tx.notificationDelivery.updateMany.mockResolvedValue({ count: 2 });
    tx.notification.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.create(createDto());

    expect(result.duplicate).toBe(true);
    expect(result.notification.id).toBe(NOTIFICATION_ID);
    expect(result.notification.status).toBe(NotificationStatus.QUEUED);
    expect(queueProducer.enqueueNotification).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a worker status when marking a replay QUEUED', async () => {
    const { service, prisma, tx } = harness;
    const existing = notification();
    const sent = notification({
      status: NotificationStatus.SENT,
      deliveries: [
        delivery(
          EMAIL_DELIVERY_ID,
          NotificationChannel.EMAIL,
          NotificationStatus.SENT,
        ),
        delivery(
          SMS_DELIVERY_ID,
          NotificationChannel.SMS,
          NotificationStatus.SENT,
        ),
      ],
    });

    prisma.notification.findUnique.mockResolvedValue(existing);
    tx.notification.findUnique
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(sent);
    tx.notificationDelivery.updateMany.mockResolvedValue({ count: 0 });
    tx.notification.updateMany.mockResolvedValue({ count: 0 });

    const result = await service.create(createDto());

    expect(result.duplicate).toBe(true);
    expect(result.notification.status).toBe(NotificationStatus.SENT);
  });

  it('recovers from a concurrent unique-constraint race', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const existing = notification();
    const queued = notification({
      status: NotificationStatus.QUEUED,
      deliveries: [
        delivery(
          EMAIL_DELIVERY_ID,
          NotificationChannel.EMAIL,
          NotificationStatus.QUEUED,
        ),
        delivery(
          SMS_DELIVERY_ID,
          NotificationChannel.SMS,
          NotificationStatus.QUEUED,
        ),
      ],
    });

    prisma.notification.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existing);
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );
    tx.notification.findUnique
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(queued);
    tx.notificationDelivery.updateMany.mockResolvedValue({ count: 2 });
    tx.notification.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.create(createDto());

    expect(result.duplicate).toBe(true);
    expect(result.notification.id).toBe(existing.id);
    expect(prisma.notification.findUnique).toHaveBeenCalledTimes(2);
    expect(queueProducer.enqueueNotification).toHaveBeenCalledTimes(1);
  });

  it('rejects a notification for an unknown user', async () => {
    const { service, prisma, tx } = harness;

    prisma.notification.findUnique.mockResolvedValue(null);
    tx.user.findUnique.mockResolvedValue(null);

    await expect(service.create(createDto())).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof NotFoundException &&
        (error.getResponse() as { code?: string }).code === 'USER_NOT_FOUND',
    );
  });

  it('returns a cursor for the next page', async () => {
    const { service, prisma } = harness;
    const query = new ListNotificationsQueryDto();
    query.limit = 2;

    prisma.notification.findMany.mockResolvedValue([
      notification({ id: NOTIFICATION_ID }),
      notification({ id: SECOND_NOTIFICATION_ID }),
      notification({ id: THIRD_NOTIFICATION_ID }),
    ]);

    const result = await service.list(query);

    expect(result.data).toHaveLength(2);
    expect(result.meta).toEqual({
      limit: 2,
      hasMore: true,
      nextCursor: SECOND_NOTIFICATION_ID,
    });
    expect(prisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 3,
      }),
    );
  });

  it('maps attempts with their delivery channel', async () => {
    const { service, prisma } = harness;
    const query = new ListAttemptsQueryDto();
    const attempt: NotificationAttempt & {
      delivery: { channel: NotificationChannel };
    } = {
      id: '99999999-9999-4999-8999-999999999999',
      deliveryId: EMAIL_DELIVERY_ID,
      provider: 'resend',
      attemptNumber: 1,
      status: AttemptStatus.FAILED,
      errorMessage: 'timeout',
      providerMessageId: null,
      createdAt: NOW,
      delivery: { channel: NotificationChannel.EMAIL },
    };

    prisma.notification.findUnique.mockResolvedValue({ id: NOTIFICATION_ID });
    prisma.notificationAttempt.findMany.mockResolvedValue([attempt]);

    const result = await service.listAttempts(NOTIFICATION_ID, query);

    expect(result.data[0]).toMatchObject({
      channel: NotificationChannel.EMAIL,
      provider: 'resend',
      status: AttemptStatus.FAILED,
      errorMessage: 'timeout',
    });
  });

  it('retries the BullMQ job and moves failed deliveries to QUEUED', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const failedEmail = delivery(
      EMAIL_DELIVERY_ID,
      NotificationChannel.EMAIL,
      NotificationStatus.FAILED,
    );
    const sentSms = delivery(
      SMS_DELIVERY_ID,
      NotificationChannel.SMS,
      NotificationStatus.SENT,
    );
    const failedNotification = notification({
      status: NotificationStatus.FAILED,
      deliveries: [failedEmail, sentSms],
    });
    const currentAfterDeliveryUpdate = notification({
      status: NotificationStatus.FAILED,
      deliveries: [
        { ...failedEmail, status: NotificationStatus.QUEUED },
        sentSms,
      ],
    });
    const queuedNotification = notification({
      status: NotificationStatus.QUEUED,
      deliveries: [
        { ...failedEmail, status: NotificationStatus.QUEUED },
        sentSms,
      ],
    });

    prisma.notification.findUnique.mockResolvedValue(failedNotification);
    queueProducer.retryNotification.mockResolvedValue([
      { channel: NotificationChannel.EMAIL, outcome: 'retried' },
    ]);
    tx.notification.findUnique
      .mockResolvedValueOnce(currentAfterDeliveryUpdate)
      .mockResolvedValueOnce(queuedNotification);
    tx.notificationDelivery.updateMany.mockResolvedValue({ count: 1 });
    tx.notification.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.retry(NOTIFICATION_ID, {
      channels: [NotificationChannel.EMAIL],
    });

    expect(result.retriedChannels).toEqual([NotificationChannel.EMAIL]);
    expect(result.notification.status).toBe(NotificationStatus.QUEUED);
    expect(queueProducer.retryNotification).toHaveBeenCalledWith(
      failedNotification,
      [failedEmail],
      undefined,
    );
    expect(tx.notificationDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: [EMAIL_DELIVERY_ID] },
        status: NotificationStatus.FAILED,
      },
      data: { status: NotificationStatus.QUEUED },
    });
    expect(tx.notification.updateMany).toHaveBeenCalledWith({
      where: { id: NOTIFICATION_ID, status: NotificationStatus.FAILED },
      data: { status: NotificationStatus.QUEUED },
    });
  });

  it('does not mark QUEUED when the retry job is already in flight', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const failedEmail = delivery(
      EMAIL_DELIVERY_ID,
      NotificationChannel.EMAIL,
      NotificationStatus.FAILED,
    );

    prisma.notification.findUnique.mockResolvedValue(
      notification({
        status: NotificationStatus.FAILED,
        deliveries: [failedEmail],
      }),
    );
    queueProducer.retryNotification.mockResolvedValue([
      { channel: NotificationChannel.EMAIL, outcome: 'in-flight' },
    ]);

    await expect(
      service.retry(NOTIFICATION_ID, {}),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConflictException &&
        (error.getResponse() as { code?: string }).code ===
          'DELIVERY_RETRY_IN_PROGRESS',
    );

    expect(tx.notificationDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a retry when no delivery failed', async () => {
    const { service, prisma, queueProducer } = harness;

    prisma.notification.findUnique.mockResolvedValue(
      notification({
        status: NotificationStatus.SENT,
        deliveries: [
          delivery(
            EMAIL_DELIVERY_ID,
            NotificationChannel.EMAIL,
            NotificationStatus.SENT,
          ),
        ],
      }),
    );

    await expect(
      service.retry(NOTIFICATION_ID, {}),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConflictException &&
        (error.getResponse() as { code?: string }).code ===
          'NO_RETRYABLE_DELIVERIES',
    );
    expect(queueProducer.retryNotification).not.toHaveBeenCalled();
  });

  it('returns 503 without marking QUEUED when Redis enqueue fails', async () => {
    const { service, prisma, tx, queueProducer } = harness;

    prisma.notification.findUnique.mockResolvedValue(null);
    tx.user.findUnique.mockResolvedValue({ id: USER_ID });
    tx.notification.create.mockResolvedValue(notification());
    queueProducer.enqueueNotification.mockRejectedValue(
      new Error('Redis unavailable'),
    );

    await expect(service.create(createDto())).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ServiceUnavailableException &&
        (error.getResponse() as { code?: string }).code ===
          'QUEUE_UNAVAILABLE',
    );

    expect(tx.notificationDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('returns 503 without resetting delivery state when retry enqueue fails', async () => {
    const { service, prisma, tx, queueProducer } = harness;
    const failedEmail = delivery(
      EMAIL_DELIVERY_ID,
      NotificationChannel.EMAIL,
      NotificationStatus.FAILED,
    );

    prisma.notification.findUnique.mockResolvedValue(
      notification({
        status: NotificationStatus.FAILED,
        deliveries: [failedEmail],
      }),
    );
    queueProducer.retryNotification.mockRejectedValue(
      new Error('Redis unavailable'),
    );

    await expect(
      service.retry(NOTIFICATION_ID, {}),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ServiceUnavailableException &&
        (error.getResponse() as { code?: string }).code ===
          'QUEUE_UNAVAILABLE',
    );

    expect(tx.notificationDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('returns the original notification for a duplicate idempotency key', async () => {
    const { service, prisma } = harness;
    const queued = notification({
      status: NotificationStatus.QUEUED,
      idempotencyRequestHash: null,
      deliveries: [
        delivery(
          EMAIL_DELIVERY_ID,
          NotificationChannel.EMAIL,
          NotificationStatus.QUEUED,
        ),
        delivery(
          SMS_DELIVERY_ID,
          NotificationChannel.SMS,
          NotificationStatus.QUEUED,
        ),
      ],
    });

    prisma.notification.findUnique.mockResolvedValue(queued);

    const result = await service.create(createDto());

    expect(result.duplicate).toBe(true);
    expect(result.notification.id).toBe(NOTIFICATION_ID);
  });

  it('rejects an idempotency key reused with a different payload', async () => {
    const { service, prisma } = harness;

    prisma.notification.findUnique.mockResolvedValue(
      notification({ idempotencyRequestHash: 'different-request-hash' }),
    );

    await expect(service.create(createDto())).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConflictException &&
        (error.getResponse() as { code?: string }).code ===
          ErrorCode.IdempotencyKeyMismatch,
    );
  });
});
