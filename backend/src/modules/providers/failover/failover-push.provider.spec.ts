import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UnrecoverableError } from 'bullmq';
import type { AppLogger } from '../../../common/logger/app.logger.js';
import type {
  PushMessage,
  PushProvider,
  PushSendResult,
} from '../push/push-provider.js';
import { FailoverPushProvider } from './failover-push.provider.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

type SendFn = (message: PushMessage) => Promise<PushSendResult>;

/** A mocked push provider: no Firebase SDK, no network. */
function mockProvider(name: string) {
  const send = jest.fn<SendFn>();
  const provider: PushProvider = { provider: name, send };
  return { provider, send };
}

function accepted(provider: string): PushSendResult {
  return {
    provider,
    messageIds: [`${provider}-msg`],
    invalidTokens: [],
    status: 'accepted',
  };
}

function httpError(statusCode: number, message = `HTTP ${statusCode}`) {
  return Object.assign(new Error(message), { statusCode });
}

const message: PushMessage = {
  tokens: ['device-token-1'],
  title: 'Order shipped',
  body: 'Your order is on its way',
};

const OPEN_MS = 10_000;

describe('FailoverPushProvider', () => {
  let logger: { warn: jest.Mock };
  let primary: ReturnType<typeof mockProvider>;
  let backup: ReturnType<typeof mockProvider>;

  function create(
    options: { failureThreshold?: number; withBackup?: boolean } = {},
  ) {
    return new FailoverPushProvider(
      primary.provider,
      options.withBackup === false ? undefined : backup.provider,
      { failureThreshold: options.failureThreshold ?? 2, openDurationMs: OPEN_MS },
      logger as unknown as AppLogger,
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    logger = { warn: jest.fn<AnyFn>() };
    primary = mockProvider('fcm-primary');
    backup = mockProvider('fcm-backup');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends through the primary provider when it is healthy', async () => {
    primary.send.mockResolvedValue(accepted('fcm-primary'));
    const failover = create();

    await expect(failover.send(message)).resolves.toEqual(
      accepted('fcm-primary'),
    );

    expect(primary.send).toHaveBeenCalledWith(message);
    expect(backup.send).not.toHaveBeenCalled();
    expect(failover.primaryCircuitState).toBe('closed');
  });

  it.each([500, 502, 503, 429])(
    'fails over to the backup on a transient HTTP %i from the primary',
    async (status) => {
      primary.send.mockRejectedValue(httpError(status));
      backup.send.mockResolvedValue(accepted('fcm-backup'));
      const failover = create();

      await expect(failover.send(message)).resolves.toEqual(
        accepted('fcm-backup'),
      );

      expect(primary.send).toHaveBeenCalledTimes(1);
      expect(backup.send).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'provider.failover.attempt',
          primary: 'fcm-primary',
          backup: 'fcm-backup',
        }),
      );
    },
  );

  it('does not fail over on a permanent failure (bad request / invalid token)', async () => {
    primary.send.mockRejectedValue(httpError(400, 'invalid registration token'));
    const failover = create();

    await expect(failover.send(message)).rejects.toMatchObject({
      message: 'invalid registration token',
      provider: 'fcm-primary',
    });
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('does not fail over on an UnrecoverableError', async () => {
    primary.send.mockRejectedValue(new UnrecoverableError('no device tokens'));
    const failover = create();

    await expect(failover.send(message)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('leaves errors without an HTTP status (e.g. network) to the queue retry', async () => {
    primary.send.mockRejectedValue(new Error('socket hang up'));
    const failover = create();

    await expect(failover.send(message)).rejects.toMatchObject({
      message: 'socket hang up',
      provider: 'fcm-primary',
    });
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('rethrows the primary error when no backup is configured', async () => {
    primary.send.mockRejectedValue(httpError(503));
    const failover = create({ withBackup: false });

    await expect(failover.send(message)).rejects.toMatchObject({
      provider: 'fcm-primary',
    });
    expect(failover.backupCircuitState).toBeUndefined();
  });

  it('tags the backup error with the backup provider when both fail', async () => {
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockRejectedValue(httpError(500, 'backup down'));
    const failover = create();

    await expect(failover.send(message)).rejects.toMatchObject({
      message: 'backup down',
      provider: 'fcm-backup',
    });
  });

  it('wraps a non-Error rejection in an Error tagged with the provider', async () => {
    primary.send.mockRejectedValue('boom');
    const failover = create();

    const error = await failover.send(message).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: 'boom', provider: 'fcm-primary' });
  });

  it('skips the primary entirely while its circuit is open', async () => {
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockResolvedValue(accepted('fcm-backup'));
    const failover = create({ failureThreshold: 2 });

    await failover.send(message);
    await failover.send(message);
    expect(failover.primaryCircuitState).toBe('open');

    primary.send.mockClear();
    await expect(failover.send(message)).resolves.toEqual(
      accepted('fcm-backup'),
    );

    expect(primary.send).not.toHaveBeenCalled();
  });

  it('fails fast when every provider circuit is open', async () => {
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockRejectedValue(httpError(503));
    const failover = create({ failureThreshold: 1 });

    // One failure opens both breakers (threshold 1).
    await expect(failover.send(message)).rejects.toThrow();
    expect(failover.primaryCircuitState).toBe('open');
    expect(failover.backupCircuitState).toBe('open');

    primary.send.mockClear();
    backup.send.mockClear();

    await expect(failover.send(message)).rejects.toMatchObject({
      message: 'All configured push providers are unavailable',
      provider: 'fcm-primary',
    });
    expect(primary.send).not.toHaveBeenCalled();
    expect(backup.send).not.toHaveBeenCalled();
  });

  it('probes the primary again after the cooldown and recovers on success', async () => {
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockResolvedValue(accepted('fcm-backup'));
    const failover = create({ failureThreshold: 1 });

    await failover.send(message);
    expect(failover.primaryCircuitState).toBe('open');

    jest.advanceTimersByTime(OPEN_MS);
    primary.send.mockResolvedValue(accepted('fcm-primary'));

    await expect(failover.send(message)).resolves.toEqual(
      accepted('fcm-primary'),
    );
    expect(failover.primaryCircuitState).toBe('closed');
  });

  it('resetCircuits() closes both breakers', async () => {
    primary.send.mockRejectedValue(httpError(503));
    backup.send.mockRejectedValue(httpError(503));
    const failover = create({ failureThreshold: 1 });
    await failover.send(message).catch(() => undefined);

    failover.resetCircuits();

    expect(failover.primaryCircuitState).toBe('closed');
    expect(failover.backupCircuitState).toBe('closed');
  });
});
