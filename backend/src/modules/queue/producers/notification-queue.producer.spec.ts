import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import {
  NotificationChannel,
  NotificationPriority,
} from '../../notifications/notifications.enums.js';
import { NOTIFICATION_JOB_NAME } from '../queue.constants.js';
import type { NotificationQueueFactory } from '../queue.factory.js';
import { NotificationQueueProducer } from './notification-queue.producer.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

const NOTIFICATION_ID = '44444444-4444-4444-8444-444444444444';
const EMAIL_DELIVERY_ID = '55555555-5555-4555-8555-555555555555';
const SMS_DELIVERY_ID = '66666666-6666-4666-8666-666666666666';

const notification = {
  id: NOTIFICATION_ID,
  userId: '11111111-1111-4111-8111-111111111111',
  eventType: 'ORDER_CONFIRMED',
  priority: NotificationPriority.HIGH,
};

const emailDelivery = {
  id: EMAIL_DELIVERY_ID,
  channel: NotificationChannel.EMAIL,
};

const smsDelivery = {
  id: SMS_DELIVERY_ID,
  channel: NotificationChannel.SMS,
};

function createHarness() {
  const queue = {
    addBulk: jest.fn<AnyFn>(),
    add: jest.fn<AnyFn>(),
    getJob: jest.fn<AnyFn>(),
    close: jest.fn<AnyFn>().mockResolvedValue(undefined),
  };

  const config = {
    notificationJobAttempts: 3,
    notificationJobBackoffMs: 25,
    notificationQueueName: 'notifications-test',
  } as unknown as AppConfigService;

  const logger = {
    log: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    debug: jest.fn<AnyFn>(),
    verbose: jest.fn<AnyFn>(),
    fatal: jest.fn<AnyFn>(),
  };

  const factory = {
    create: jest.fn<AnyFn>(() => queue),
  };

  return {
    producer: new NotificationQueueProducer(
      config,
      logger as unknown as AppLogger,
      factory as unknown as NotificationQueueFactory,
    ),
    queue,
    factory,
    logger,
  };
}

describe('NotificationQueueProducer', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  it('adds one stable-id job per channel without putting the payload in Redis', async () => {
    const { producer, queue } = harness;
    queue.addBulk.mockResolvedValue([
      { id: `${NOTIFICATION_ID}_EMAIL` },
      { id: `${NOTIFICATION_ID}_SMS` },
    ]);

    await producer.enqueueNotification(
      notification,
      [emailDelivery, smsDelivery],
      'request-123',
    );

    expect(queue.addBulk).toHaveBeenCalledTimes(1);

    const jobs = queue.addBulk.mock.calls[0][0] as Array<{
      name: string;
      data: Record<string, unknown>;
      opts: {
        jobId: string;
        attempts: number;
        backoff: { type: string; delay: number };
        removeOnFail: boolean;
      };
    }>;

    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.opts.jobId)).toEqual([
      `${NOTIFICATION_ID}_EMAIL`,
      `${NOTIFICATION_ID}_SMS`,
    ]);
    expect(jobs.map((job) => job.name)).toEqual([
      NOTIFICATION_JOB_NAME,
      NOTIFICATION_JOB_NAME,
    ]);
    expect(jobs[0].data).toMatchObject({
      notificationId: NOTIFICATION_ID,
      deliveryId: EMAIL_DELIVERY_ID,
      channel: NotificationChannel.EMAIL,
      correlationId: 'request-123',
    });
    expect(jobs[0].data).not.toHaveProperty('payload');
    expect(jobs[0].opts).toMatchObject({
      attempts: 3,
      backoff: { type: 'exponential', delay: 25 },
      removeOnFail: false,
    });
  });

  it('does not touch Redis when there is nothing to enqueue', async () => {
    const { producer, factory, queue } = harness;

    await producer.enqueueNotification(notification, []);

    expect(factory.create).not.toHaveBeenCalled();
    expect(queue.addBulk).not.toHaveBeenCalled();
  });

  it('retries an existing failed job instead of creating a duplicate', async () => {
    const { producer, queue } = harness;
    const retry = jest.fn<AnyFn>().mockResolvedValue(undefined);
    queue.getJob.mockResolvedValue({
      getState: jest.fn<AnyFn>().mockResolvedValue('failed'),
      retry,
    });

    const result = await producer.retryNotification(notification, [
      emailDelivery,
    ]);

    expect(result).toEqual([
      { channel: NotificationChannel.EMAIL, outcome: 'retried' },
    ]);
    expect(queue.getJob).toHaveBeenCalledWith(`${NOTIFICATION_ID}_EMAIL`);
    expect(retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('recreates a missing job with the same stable id', async () => {
    const { producer, queue } = harness;
    queue.getJob.mockResolvedValue(undefined);
    queue.add.mockResolvedValue({ id: `${NOTIFICATION_ID}_EMAIL` });

    const result = await producer.retryNotification(notification, [
      emailDelivery,
    ]);

    expect(result).toEqual([
      { channel: NotificationChannel.EMAIL, outcome: 'created' },
    ]);
    expect(queue.add).toHaveBeenCalledWith(
      NOTIFICATION_JOB_NAME,
      expect.objectContaining({
        notificationId: NOTIFICATION_ID,
        deliveryId: EMAIL_DELIVERY_ID,
        channel: NotificationChannel.EMAIL,
      }),
      expect.objectContaining({ jobId: `${NOTIFICATION_ID}_EMAIL` }),
    );
  });

  it('does not enqueue when the job is already waiting', async () => {
    const { producer, queue } = harness;
    const retry = jest.fn<AnyFn>();
    queue.getJob.mockResolvedValue({
      getState: jest.fn<AnyFn>().mockResolvedValue('waiting'),
      retry,
    });

    const result = await producer.retryNotification(notification, [
      emailDelivery,
    ]);

    expect(result).toEqual([
      { channel: NotificationChannel.EMAIL, outcome: 'in-flight' },
    ]);
    expect(retry).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('fails a retry when BullMQ reports an unknown job state', async () => {
    const { producer, queue } = harness;
    queue.getJob.mockResolvedValue({
      getState: jest.fn<AnyFn>().mockResolvedValue('unknown'),
      retry: jest.fn<AnyFn>(),
    });

    await expect(
      producer.retryNotification(notification, [emailDelivery]),
    ).rejects.toThrow('unknown');

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('closes the queue once on shutdown', async () => {
    const { producer, queue } = harness;
    queue.addBulk.mockResolvedValue([]);

    await producer.enqueueNotification(notification, [emailDelivery]);
    await producer.onApplicationShutdown();
    await producer.onApplicationShutdown();

    expect(queue.close).toHaveBeenCalledTimes(1);
  });
});
