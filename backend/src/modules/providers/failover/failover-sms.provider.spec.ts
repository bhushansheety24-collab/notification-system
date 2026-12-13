import { describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type {
  SmsMessage,
  SmsProvider,
  SmsSendResult,
} from '../sms/sms-provider.js';
import { FailoverSmsProvider } from './failover-sms.provider.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

type SendFn = (message: SmsMessage) => Promise<SmsSendResult>;

function mockProvider(name: string) {
  const send = jest.fn<SendFn>();
  const provider: SmsProvider = { provider: name, send };
  return { provider, send };
}

const logger = { warn: jest.fn<AnyFn>() } as unknown as AppLogger;
const message: SmsMessage = { to: '+15551234567', body: 'Your code is 1234' };

function httpError(statusCode: number) {
  return Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
}

describe('FailoverSmsProvider', () => {
  it('fails over to the backup SMS provider on a 5xx', async () => {
    const primary = mockProvider('twilio-primary');
    const backup = mockProvider('twilio-backup');
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockResolvedValue({
      provider: 'twilio-backup',
      messageId: 'SM-2',
      status: 'accepted',
    });

    const failover = new FailoverSmsProvider(
      primary.provider,
      backup.provider,
      { failureThreshold: 3, openDurationMs: 10_000 },
      logger,
    );

    await expect(failover.send(message)).resolves.toMatchObject({
      provider: 'twilio-backup',
    });
  });

  it('does not fail over when the recipient number is rejected (4xx)', async () => {
    const primary = mockProvider('twilio-primary');
    const backup = mockProvider('twilio-backup');
    primary.send.mockRejectedValue(httpError(400));

    const failover = new FailoverSmsProvider(
      primary.provider,
      backup.provider,
      { failureThreshold: 3, openDurationMs: 10_000 },
      logger,
    );

    await expect(failover.send(message)).rejects.toMatchObject({
      provider: 'twilio-primary',
    });
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('reports all SMS providers unavailable when both circuits are open', async () => {
    const primary = mockProvider('twilio-primary');
    const backup = mockProvider('twilio-backup');
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockRejectedValue(httpError(503));

    const failover = new FailoverSmsProvider(
      primary.provider,
      backup.provider,
      { failureThreshold: 1, openDurationMs: 10_000 },
      logger,
    );

    await failover.send(message).catch(() => undefined);

    await expect(failover.send(message)).rejects.toThrow(
      'All configured SMS providers are unavailable',
    );
  });
});
