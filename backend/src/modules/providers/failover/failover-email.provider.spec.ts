import { describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type { EmailMessage, EmailProvider, EmailSendResult } from '../email/email-provider.js';
import { FailoverEmailProvider } from './failover-email.provider.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

function createProvider(name: string, behavior: (message: EmailMessage) => Promise<EmailSendResult>) {
  return {
    provider: name,
    send: jest.fn<AnyFn>(behavior),
  } as unknown as EmailProvider;
}

const logger = {
  warn: jest.fn<AnyFn>(),
} as unknown as AppLogger;

const message: EmailMessage = {
  to: 'user@example.com',
  subject: 'Hello',
  html: '<p>Hello</p>',
};

describe('FailoverEmailProvider', () => {
  it('uses the primary provider on success', async () => {
    const primary = createProvider('resend-primary', async () => ({
      provider: 'resend-primary',
      messageId: 'msg-1',
    }));
    const backup = createProvider('resend-backup', async () => ({
      provider: 'resend-backup',
      messageId: 'msg-2',
    }));

    const failover = new FailoverEmailProvider(
      primary,
      backup,
      { failureThreshold: 1, openDurationMs: 10_000 },
      logger,
    );

    const result = await failover.send(message);

    expect(result).toEqual({ provider: 'resend-primary', messageId: 'msg-1' });
    expect(primary.send).toHaveBeenCalledTimes(1);
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('fails over to the backup for a retryable HTTP failure', async () => {
    const primary = createProvider('resend-primary', async () => {
      throw Object.assign(new Error('server error'), { statusCode: 503 });
    });
    const backup = createProvider('resend-backup', async () => ({
      provider: 'resend-backup',
      messageId: 'msg-2',
    }));

    const failover = new FailoverEmailProvider(
      primary,
      backup,
      { failureThreshold: 2, openDurationMs: 10_000 },
      logger,
    );

    const result = await failover.send(message);

    expect(result).toEqual({ provider: 'resend-backup', messageId: 'msg-2' });
    expect(primary.send).toHaveBeenCalledTimes(1);
    expect(backup.send).toHaveBeenCalledTimes(1);
  });

  it('does not fail over for a permanent failure', async () => {
    const primary = createProvider('resend-primary', async () => {
      throw Object.assign(new Error('invalid recipient'), {
        statusCode: 400,
        retryable: false,
      });
    });
    const backup = createProvider('resend-backup', async () => ({
      provider: 'resend-backup',
      messageId: 'msg-2',
    }));

    const failover = new FailoverEmailProvider(
      primary,
      backup,
      { failureThreshold: 2, openDurationMs: 10_000 },
      logger,
    );

    await expect(failover.send(message)).rejects.toThrow('invalid recipient');
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('does not fail over when the primary failure has no HTTP status', async () => {
    const primary = createProvider('resend-primary', async () => {
      throw new Error('socket timeout');
    });
    const backup = createProvider('resend-backup', async () => ({
      provider: 'resend-backup',
      messageId: 'msg-2',
    }));

    const failover = new FailoverEmailProvider(
      primary,
      backup,
      { failureThreshold: 2, openDurationMs: 10_000 },
      logger,
    );

    await expect(failover.send(message)).rejects.toThrow('socket timeout');
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('opens the circuit after repeated failures', async () => {
    const primary = createProvider('resend-primary', async () => {
      throw Object.assign(new Error('server error'), { statusCode: 503 });
    });
    const backup = createProvider('resend-backup', async () => ({
      provider: 'resend-backup',
      messageId: 'msg-2',
    }));

    const failover = new FailoverEmailProvider(
      primary,
      backup,
      { failureThreshold: 1, openDurationMs: 10_000 },
      logger,
    );

    await expect(failover.send(message)).resolves.toMatchObject({
      provider: 'resend-backup',
    });

    // Primary circuit is open; backup should be used directly.
    await expect(failover.send(message)).resolves.toMatchObject({
      provider: 'resend-backup',
    });
    expect(primary.send).toHaveBeenCalledTimes(1);
  });
});
