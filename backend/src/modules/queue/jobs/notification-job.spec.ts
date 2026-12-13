import { describe, expect, it } from '@jest/globals';
import {
  NotificationChannel,
  NotificationPriority,
} from '../../notifications/notifications.enums.js';
import {
  InvalidNotificationJobError,
  notificationJobId,
  parseNotificationJob,
} from './notification-job.js';

const validJob = {
  notificationId: '44444444-4444-4444-8444-444444444444',
  deliveryId: '55555555-5555-4555-8555-555555555555',
  userId: '11111111-1111-4111-8111-111111111111',
  channel: NotificationChannel.EMAIL,
  eventType: 'ORDER_CONFIRMED',
  priority: NotificationPriority.HIGH,
  enqueuedAt: '2026-01-01T00:00:00.000Z',
};

describe('parseNotificationJob', () => {
  it('accepts a well-formed job payload from Redis', () => {
    expect(parseNotificationJob(validJob)).toMatchObject(validJob);
  });

  it('rejects a payload with a malformed id', () => {
    expect(() =>
      parseNotificationJob({ ...validJob, deliveryId: 'not-a-uuid' }),
    ).toThrow(InvalidNotificationJobError);
  });

  it('rejects an unknown channel', () => {
    expect(() =>
      parseNotificationJob({ ...validJob, channel: 'CARRIER_PIGEON' }),
    ).toThrow(InvalidNotificationJobError);
  });

  it('rejects unexpected fields such as message bodies or PII', () => {
    const error = (() => {
      try {
        parseNotificationJob({ ...validJob, email: 'user@example.com' });
        return undefined;
      } catch (caught) {
        return caught as InvalidNotificationJobError;
      }
    })();

    expect(error).toBeInstanceOf(InvalidNotificationJobError);
    expect(error?.details.join(' ')).toMatch(/email/);
  });
});

describe('notificationJobId', () => {
  it('is stable per notification + channel, so BullMQ deduplicates it', () => {
    const first = notificationJobId(validJob.notificationId, NotificationChannel.SMS);
    const second = notificationJobId(validJob.notificationId, NotificationChannel.SMS);

    expect(first).toBe(second);
    expect(first).toBe(`${validJob.notificationId}_SMS`);
    // BullMQ rejects ':' in custom job ids.
    expect(first).not.toContain(':');
  });
});
