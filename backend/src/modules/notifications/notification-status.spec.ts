import { describe, expect, it } from '@jest/globals';
import { deriveNotificationStatus } from './notification-status.js';
import { NotificationStatus as S } from './notifications.enums.js';

const rollUp = (...statuses: S[]) =>
  deriveNotificationStatus(statuses.map((status) => ({ status })));

describe('deriveNotificationStatus', () => {
  it.each<[string, S[], S]>([
    ['no deliveries yet', [], S.PENDING],
    ['any channel still processing', [S.SENT, S.PROCESSING, S.FAILED], S.PROCESSING],
    ['a channel queued for retry beats a failure', [S.FAILED, S.QUEUED], S.QUEUED],
    ['every channel delivered', [S.DELIVERED, S.DELIVERED], S.DELIVERED],
    ['a failure with the others finished', [S.SENT, S.FAILED], S.FAILED],
    ['sent and delivered', [S.SENT, S.DELIVERED], S.SENT],
    ['every channel cancelled', [S.CANCELLED, S.CANCELLED], S.CANCELLED],
    ['every channel suppressed', [S.SUPPRESSED], S.SUPPRESSED],
  ])('%s', (_label, statuses, expected) => {
    expect(rollUp(...statuses)).toBe(expected);
  });
});
