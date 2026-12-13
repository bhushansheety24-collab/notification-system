import { describe, expect, it, jest } from '@jest/globals';
import { UnrecoverableError } from 'bullmq';
import { EmailChannelDeliveryHandler } from './email-channel-delivery.handler.js';
import type { EmailProvider } from '../email/email-provider.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

describe('EmailChannelDeliveryHandler', () => {
  it('delegates EMAIL delivery to the email provider', async () => {
    const send = jest.fn<AnyFn>().mockResolvedValue({
      provider: 'resend',
      messageId: 'msg_123',
    });
    const emailProvider: EmailProvider = {
      provider: 'resend',
      send,
    };

    const handler = new EmailChannelDeliveryHandler(
      emailProvider,
      { log: jest.fn<AnyFn>() } as never,
    );

    const result = await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientEmail: 'user@example.com',
      channel: NotificationChannel.EMAIL,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: { orderId: '123', subject: 'Order confirmed' },
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(result).toEqual({
      provider: 'resend',
      providerMessageId: 'msg_123',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user@example.com',
        subject: 'Order confirmed',
      }),
    );
  });

  it('uses payload.to as a recipient override', async () => {
    const send = jest.fn<AnyFn>().mockResolvedValue({
      provider: 'resend',
      messageId: 'msg_123',
    });
    const emailProvider: EmailProvider = {
      provider: 'resend',
      send,
    };

    const handler = new EmailChannelDeliveryHandler(
      emailProvider,
      { log: jest.fn<AnyFn>() } as never,
    );

    await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientEmail: 'db@example.com',
      channel: NotificationChannel.EMAIL,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: { to: 'override@example.com' },
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'override@example.com' }),
    );
  });

  it('throws an unrecoverable error for a non-email channel', async () => {
    const handler = new EmailChannelDeliveryHandler(
      { provider: 'resend', send: jest.fn<AnyFn>() } as never,
      { log: jest.fn<AnyFn>() } as never,
    );

    await expect(
      handler.deliver({
        notificationId: 'notification-1',
        deliveryId: 'delivery-1',
        userId: 'user-1',
        channel: NotificationChannel.SMS,
        eventType: 'ORDER_CONFIRMED',
        priority: 'HIGH' as never,
        payload: {},
        attemptNumber: 1,
        jobId: 'job-1',
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
