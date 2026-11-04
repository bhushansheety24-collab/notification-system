import { describe, expect, it, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { SmsChannelDeliveryHandler } from './sms-channel-delivery.handler.js';
import type { SmsProvider } from '../sms/sms-provider.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';

describe('SmsChannelDeliveryHandler', () => {
  it('delegates SMS delivery to the SMS provider', async () => {
    const send = vi.fn().mockResolvedValue({
      provider: 'twilio',
      messageId: 'SM123',
      status: 'accepted',
    });
    const smsProvider: SmsProvider = {
      provider: 'twilio',
      send,
    };

    const handler = new SmsChannelDeliveryHandler(
      smsProvider,
      { log: vi.fn() } as never,
    );

    const result = await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientPhone: '+15551234567',
      channel: NotificationChannel.SMS,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: { body: 'Hello' },
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(result).toEqual({
      provider: 'twilio',
      providerMessageId: 'SM123',
      status: 'accepted',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '+15551234567',
        body: 'Hello',
      }),
    );
  });

  it('uses payload.to as a recipient override', async () => {
    const send = vi.fn().mockResolvedValue({
      provider: 'twilio',
      messageId: 'SM123',
      status: 'accepted',
    });
    const smsProvider: SmsProvider = {
      provider: 'twilio',
      send,
    };

    const handler = new SmsChannelDeliveryHandler(
      smsProvider,
      { log: vi.fn() } as never,
    );

    await handler.deliver({
      notificationId: 'notification-1',
      deliveryId: 'delivery-1',
      userId: 'user-1',
      recipientPhone: '+15550000000',
      channel: NotificationChannel.SMS,
      eventType: 'ORDER_CONFIRMED',
      priority: 'HIGH' as never,
      payload: { to: '+15551234567', body: 'Hello' },
      attemptNumber: 1,
      jobId: 'job-1',
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: '+15551234567' }),
    );
  });

  it('throws an unrecoverable error for an invalid phone number', async () => {
    const handler = new SmsChannelDeliveryHandler(
      { provider: 'twilio', send: vi.fn() } as never,
      { log: vi.fn() } as never,
    );

    await expect(
      handler.deliver({
        notificationId: 'notification-1',
        deliveryId: 'delivery-1',
        userId: 'user-1',
        recipientPhone: '5551234567',
        channel: NotificationChannel.SMS,
        eventType: 'ORDER_CONFIRMED',
        priority: 'HIGH' as never,
        payload: {},
        attemptNumber: 1,
        jobId: 'job-1',
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws an unrecoverable error for a non-SMS channel', async () => {
    const handler = new SmsChannelDeliveryHandler(
      { provider: 'twilio', send: vi.fn() } as never,
      { log: vi.fn() } as never,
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
