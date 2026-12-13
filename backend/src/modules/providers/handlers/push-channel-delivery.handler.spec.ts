import { describe, expect, it, jest } from '@jest/globals';
import { UnrecoverableError } from 'bullmq';
import { PushChannelDeliveryHandler } from './push-channel-delivery.handler.js';
import type { PushProvider } from '../push/push-provider.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

describe('PushChannelDeliveryHandler', () => {
  it('delegates PUSH delivery to the push provider', async () => {
    const send = jest.fn<AnyFn>().mockResolvedValue({
      provider: 'firebase',
      messageIds: ['msg_123'],
      invalidTokens: [],
      status: 'accepted',
    });
    const pushProvider: PushProvider = {
      provider: 'firebase',
      send,
    };

    const prisma = {
      deviceToken: { deleteMany: jest.fn<AnyFn>().mockResolvedValue({ count: 0 }) },
    };

    const handler = new PushChannelDeliveryHandler(
      pushProvider,
      prisma as never,
      { log: jest.fn<AnyFn>(), warn: jest.fn<AnyFn>() } as never,
    );

    const result = await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientDeviceTokens: ['token-1'],
      channel: NotificationChannel.PUSH,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: { title: 'Order confirmed', body: 'Thank you' },
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(result).toEqual({
      provider: 'firebase',
      providerMessageId: 'msg_123',
      status: 'accepted',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens: ['token-1'],
        title: 'Order confirmed',
        body: 'Thank you',
      }),
    );
  });

  it('removes invalid device tokens', async () => {
    const send = jest.fn<AnyFn>().mockResolvedValue({
      provider: 'firebase',
      messageIds: ['msg_123'],
      invalidTokens: ['bad-token'],
      status: 'accepted',
    });
    const pushProvider: PushProvider = {
      provider: 'firebase',
      send,
    };

    const deleteMany = jest.fn<AnyFn>().mockResolvedValue({ count: 1 });
    const prisma = {
      deviceToken: { deleteMany },
    };

    const handler = new PushChannelDeliveryHandler(
      pushProvider,
      prisma as never,
      { log: jest.fn<AnyFn>(), warn: jest.fn<AnyFn>() } as never,
    );

    await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientDeviceTokens: ['good-token', 'bad-token'],
      channel: NotificationChannel.PUSH,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: {},
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ['bad-token'] } },
    });
  });

  it('throws when there are no device tokens', async () => {
    const handler = new PushChannelDeliveryHandler(
      { provider: 'firebase', send: jest.fn<AnyFn>() } as never,
      { deviceToken: { deleteMany: jest.fn<AnyFn>() } } as never,
      { log: jest.fn<AnyFn>(), warn: jest.fn<AnyFn>() } as never,
    );

    await expect(
      handler.deliver({
        notificationId: 'notification-1',
        deliveryId: 'delivery-1',
        userId: 'user-1',
        channel: NotificationChannel.PUSH,
        eventType: 'ORDER_CONFIRMED',
        priority: 'HIGH' as never,
        payload: {},
        attemptNumber: 1,
        jobId: 'job-1',
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws an unrecoverable error for a non-push channel', async () => {
    const handler = new PushChannelDeliveryHandler(
      { provider: 'firebase', send: jest.fn<AnyFn>() } as never,
      { deviceToken: { deleteMany: jest.fn<AnyFn>() } } as never,
      { log: jest.fn<AnyFn>(), warn: jest.fn<AnyFn>() } as never,
    );

    await expect(
      handler.deliver({
        notificationId: 'notification-1',
        deliveryId: 'delivery-1',
        userId: 'user-1',
        channel: NotificationChannel.EMAIL,
        eventType: 'ORDER_CONFIRMED',
        priority: 'HIGH' as never,
        payload: {},
        attemptNumber: 1,
        jobId: 'job-1',
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
