import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UnrecoverableError, type Job } from 'bullmq';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import {
  AttemptStatus,
  NotificationChannel,
  NotificationPriority,
  NotificationStatus,
} from '../../notifications/notifications.enums.js';
import type { NotificationJobData } from '../jobs/notification-job.js';
import type { ChannelDeliveryHandler } from '../ports/channel-delivery-handler.js';
import { FakePrisma } from '../../../../test/support/fake-prisma.js';
import { DeadLetterService } from '../dead-letter/dead-letter.service.js';
import { NotificationJobProcessor } from './notification-job.processor.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

const USER_ID = '11111111-1111-4111-8111-111111111111';

const silentLogger = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};

function createHarness() {
  const prisma = new FakePrisma();
  prisma.seedUser(USER_ID);

  const notification = prisma.seedNotification({
    userId: USER_ID,
    idempotencyKey: `test-${Math.random()}`,
    eventType: 'ORDER_CONFIRMED',
    status: NotificationStatus.QUEUED,
    payload: { orderId: '123' },
    channels: [
      {
        channel: NotificationChannel.EMAIL,
        status: NotificationStatus.QUEUED,
      },
    ],
  });

  const delivery = prisma.deliveries.find(
    (candidate) => candidate.notificationId === notification.id,
  )!;

  const handler = {
    provider: 'test-provider',
    deliver: jest.fn<AnyFn>(),
  };

  const deadLetters = {
    record: jest.fn<AnyFn>().mockResolvedValue(undefined),
  };

  const processor = new NotificationJobProcessor(
    prisma as unknown as PrismaService,
    handler as unknown as ChannelDeliveryHandler,
    deadLetters as unknown as DeadLetterService,
    silentLogger as unknown as AppLogger,
  );

  return { prisma, notification, delivery, handler, deadLetters, processor };
}

interface JobOverrides {
  id?: string;
  data?: Partial<NotificationJobData>;
  attempts?: number;
  attemptsMade?: number;
}

function makeJob(overrides: JobOverrides = {}): Job<NotificationJobData> {
  const { attempts, data, ...rest } = overrides;

  return {
    id: 'job-1',
    data: {
      notificationId: '44444444-4444-4444-8444-444444444444',
      deliveryId: '55555555-5555-4555-8555-555555555555',
      userId: USER_ID,
      channel: NotificationChannel.EMAIL,
      eventType: 'ORDER_CONFIRMED',
      priority: NotificationPriority.HIGH,
      correlationId: 'request-1',
      enqueuedAt: new Date().toISOString(),
      ...data,
    },
    opts: { attempts: attempts ?? 3 },
    attemptsMade: 0,
    ...rest,
  } as unknown as Job<NotificationJobData>;
}

function jobFor(
  harness: ReturnType<typeof createHarness>,
  overrides: JobOverrides = {},
): Job<NotificationJobData> {
  const { data, ...rest } = overrides;

  return makeJob({
    data: {
      notificationId: harness.notification.id,
      deliveryId: harness.delivery.id,
      userId: harness.notification.userId,
      channel: harness.delivery.channel,
      eventType: harness.notification.eventType,
      priority: harness.notification.priority,
      ...data,
    },
    ...rest,
  });
}

describe('NotificationJobProcessor', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  it('marks a delivery SENT and records a successful attempt', async () => {
    harness.handler.deliver.mockResolvedValue({
      provider: 'test-provider',
      providerMessageId: 'provider-1',
    });

    await harness.processor.process(jobFor(harness));

    expect(harness.handler.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationId: harness.notification.id,
        deliveryId: harness.delivery.id,
        channel: NotificationChannel.EMAIL,
        payload: { orderId: '123' },
        attemptNumber: 1,
        correlationId: 'request-1',
      }),
    );
    expect(
      harness.prisma.deliveries.find(
        (delivery) => delivery.id === harness.delivery.id,
      )?.status,
    ).toBe(NotificationStatus.SENT);
    expect(
      harness.prisma.notifications.find(
        (notification) => notification.id === harness.notification.id,
      )?.status,
    ).toBe(NotificationStatus.SENT);
    expect(harness.prisma.attempts).toHaveLength(1);
    expect(harness.prisma.attempts[0]).toMatchObject({
      deliveryId: harness.delivery.id,
      provider: 'test-provider',
      attemptNumber: 1,
      status: AttemptStatus.SUCCESS,
    });
  });

  it('skips a delivery that is already terminal', async () => {
    harness.delivery.status = NotificationStatus.SENT;

    await harness.processor.process(jobFor(harness));

    expect(harness.handler.deliver).not.toHaveBeenCalled();
    expect(harness.prisma.attempts).toHaveLength(0);
  });

  it('keeps a retryable failure QUEUED and records the attempt', async () => {
    harness.handler.deliver.mockRejectedValue(new Error('provider timeout'));

    await expect(
      harness.processor.process(jobFor(harness, { attempts: 3 })),
    ).rejects.toThrow('provider timeout');

    expect(
      harness.prisma.deliveries.find(
        (delivery) => delivery.id === harness.delivery.id,
      )?.status,
    ).toBe(NotificationStatus.QUEUED);
    expect(
      harness.prisma.notifications.find(
        (notification) => notification.id === harness.notification.id,
      )?.status,
    ).toBe(NotificationStatus.QUEUED);
    expect(harness.prisma.attempts[0]).toMatchObject({
      deliveryId: harness.delivery.id,
      provider: 'test-provider',
      attemptNumber: 1,
      status: AttemptStatus.FAILED,
      errorMessage: 'provider timeout',
    });
  });

  it('marks the final failed attempt FAILED', async () => {
    harness.handler.deliver.mockRejectedValue(new Error('provider timeout'));

    await expect(
      harness.processor.process(
        jobFor(harness, { attempts: 3, attemptsMade: 2 }),
      ),
    ).rejects.toThrow('provider timeout');

    expect(
      harness.prisma.deliveries.find(
        (delivery) => delivery.id === harness.delivery.id,
      )?.status,
    ).toBe(NotificationStatus.FAILED);
    expect(
      harness.prisma.notifications.find(
        (notification) => notification.id === harness.notification.id,
      )?.status,
    ).toBe(NotificationStatus.FAILED);
  });

  it('numbers a manual retry after the previous attempts', async () => {
    harness.prisma.addAttempt(harness.delivery.id, {
      provider: 'test-provider',
      attemptNumber: 1,
      status: AttemptStatus.FAILED,
      errorMessage: 'previous failure',
    });
    harness.handler.deliver.mockResolvedValue({ provider: 'test-provider' });

    await harness.processor.process(
      jobFor(harness, { attempts: 3, attemptsMade: 0 }),
    );

    expect(harness.prisma.attempts).toHaveLength(2);
    expect(harness.prisma.attempts[1]).toMatchObject({
      attemptNumber: 2,
      status: AttemptStatus.SUCCESS,
    });
  });

  it('fails an invalid job without calling the provider', async () => {
    const invalid = makeJob({
      data: {
        deliveryId: 'not-a-uuid',
      },
    });

    await expect(harness.processor.process(invalid)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(harness.handler.deliver).not.toHaveBeenCalled();
  });

  it('fails an unrecoverable mismatch and records the failure', async () => {
    const mismatch = jobFor(harness, {
      data: { channel: NotificationChannel.SMS },
    });

    await expect(
      harness.processor.process(mismatch),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(harness.handler.deliver).not.toHaveBeenCalled();
    expect(
      harness.prisma.deliveries.find(
        (delivery) => delivery.id === harness.delivery.id,
      )?.status,
    ).toBe(NotificationStatus.FAILED);
  });
});

describe('NotificationJobProcessor retry handling', () => {
  let harness: ReturnType<typeof createHarness>;

  const deliveryStatus = () =>
    harness.prisma.deliveries.find(
      (delivery) => delivery.id === harness.delivery.id,
    )?.status;

  beforeEach(() => {
    harness = createHarness();
  });

  it('rethrows a transient failure so BullMQ schedules a retry, without dead-lettering', async () => {
    harness.handler.deliver.mockRejectedValue(new Error('provider timeout'));

    await expect(
      harness.processor.process(jobFor(harness, { attempts: 3, attemptsMade: 0 })),
    ).rejects.toThrow('provider timeout');

    expect(deliveryStatus()).toBe(NotificationStatus.QUEUED);
    expect(harness.deadLetters.record).not.toHaveBeenCalled();
  });

  it('dead-letters the job on the final attempt', async () => {
    const failure = new Error('provider timeout');
    harness.handler.deliver.mockRejectedValue(failure);

    await expect(
      harness.processor.process(
        jobFor(harness, { id: 'job-42', attempts: 3, attemptsMade: 2 }),
      ),
    ).rejects.toBe(failure);

    expect(deliveryStatus()).toBe(NotificationStatus.FAILED);
    expect(harness.deadLetters.record).toHaveBeenCalledWith(
      { id: 'job-42', attemptsMade: 2 },
      {
        id: harness.delivery.id,
        notificationId: harness.notification.id,
        channel: NotificationChannel.EMAIL,
      },
      failure,
    );
  });

  it('short-circuits retries for a permanent provider failure (retryable: false)', async () => {
    const permanent = Object.assign(new Error('invalid recipient'), {
      retryable: false,
    });
    harness.handler.deliver.mockRejectedValue(permanent);

    // First of three attempts, but the error is permanent: fail now.
    await expect(
      harness.processor.process(jobFor(harness, { attempts: 3, attemptsMade: 0 })),
    ).rejects.toBe(permanent);

    expect(deliveryStatus()).toBe(NotificationStatus.FAILED);
    expect(harness.deadLetters.record).toHaveBeenCalledTimes(1);
  });

  it('treats a raw HTTP 4xx as permanent but 429 as retryable', async () => {
    harness.handler.deliver.mockRejectedValueOnce(
      Object.assign(new Error('too many requests'), { statusCode: 429 }),
    );

    await expect(
      harness.processor.process(jobFor(harness, { attempts: 3 })),
    ).rejects.toThrow();
    expect(deliveryStatus()).toBe(NotificationStatus.QUEUED);

    harness.handler.deliver.mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), { statusCode: 403 }),
    );

    await expect(
      harness.processor.process(jobFor(harness, { attempts: 3 })),
    ).rejects.toThrow();
    expect(deliveryStatus()).toBe(NotificationStatus.FAILED);
  });

  it('records the failover provider that actually failed on the attempt row', async () => {
    harness.handler.deliver.mockRejectedValue(
      Object.assign(new Error('backup down'), { provider: 'resend-backup' }),
    );

    await expect(
      harness.processor.process(jobFor(harness)),
    ).rejects.toThrow('backup down');

    expect(harness.prisma.attempts[0]).toMatchObject({
      provider: 'resend-backup',
      status: AttemptStatus.FAILED,
    });
  });

  it('passes a provider idempotency key that is stable per attempt number', async () => {
    harness.handler.deliver.mockRejectedValueOnce(new Error('timeout'));
    harness.handler.deliver.mockResolvedValueOnce({ provider: 'test-provider' });

    await harness.processor
      .process(jobFor(harness, { attemptsMade: 0 }))
      .catch(() => undefined);
    await harness.processor.process(jobFor(harness, { attemptsMade: 1 }));

    const keys = harness.handler.deliver.mock.calls.map(
      ([input]) => (input as { idempotencyKey: string }).idempotencyKey,
    );
    const prefix = `${harness.notification.id}:${NotificationChannel.EMAIL}`;

    expect(keys).toEqual([`${prefix}:1`, `${prefix}:2`]);
    expect(deliveryStatus()).toBe(NotificationStatus.SENT);
  });

  it('still surfaces the provider error when writing the dead letter fails', async () => {
    const failure = new Error('provider timeout');
    harness.handler.deliver.mockRejectedValue(failure);
    harness.deadLetters.record.mockRejectedValue(new Error('postgres down'));

    await expect(
      harness.processor.process(jobFor(harness, { attempts: 1 })),
    ).rejects.toBe(failure);
  });
});
