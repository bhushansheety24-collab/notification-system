import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirebasePushProvider } from './firebase-push.provider.js';
import { FirebasePushError } from '../../../common/errors/firebase-push.error.js';
import { getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { readFileSync } from 'node:fs';

const sendEachForMulticast = vi.fn();

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(() =>
    JSON.stringify({
      project_id: 'project-id',
      client_email: 'firebase@example.com',
      private_key: '-----BEGIN PRIVATE KEY-----\\nKEY\\n-----END PRIVATE KEY-----',
    }),
  ),
}));

vi.mock('firebase-admin/app', () => ({
  getApps: vi.fn(() => []),
  getApp: vi.fn(),
  initializeApp: vi.fn(() => ({})),
  cert: vi.fn(() => ({})),
}));

vi.mock('firebase-admin/messaging', () => ({
  getMessaging: vi.fn(() => ({ sendEachForMulticast })),
}));

describe('FirebasePushProvider', () => {
  const config = {
    firebaseServiceAccountPath: 'firebase/service-account.json',
  };

  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  let sendEachForMulticast: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendEachForMulticast = vi.fn();
    vi.mocked(getApps).mockReturnValue([] as never);
    vi.mocked(getMessaging).mockReturnValue({
      sendEachForMulticast,
    } as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('sends a push notification and returns accepted message ids', async () => {
    sendEachForMulticast.mockResolvedValue({
      successCount: 1,
      failureCount: 0,
      responses: [{ success: true, messageId: 'msg_123' }],
    });

    const provider = new FirebasePushProvider(config as never, logger as never);

    const result = await provider.send({
      tokens: ['token-1'],
      title: 'Order confirmed',
      body: 'Thank you',
    });

    expect(result).toEqual({
      provider: 'firebase',
      messageIds: ['msg_123'],
      invalidTokens: [],
      status: 'accepted',
    });
    expect(sendEachForMulticast).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens: ['token-1'],
        notification: { title: 'Order confirmed', body: 'Thank you' },
      }),
    );
  });

  it('returns invalid tokens without throwing when all tokens are invalid', async () => {
    sendEachForMulticast.mockResolvedValue({
      successCount: 0,
      failureCount: 1,
      responses: [
        {
          success: false,
          error: {
            code: 'messaging/registration-token-not-registered',
            message: 'not registered',
          },
        },
      ],
    });

    const provider = new FirebasePushProvider(config as never, logger as never);

    const result = await provider.send({
      tokens: ['bad-token'],
    });

    expect(result).toEqual({
      provider: 'firebase',
      messageIds: [],
      invalidTokens: ['bad-token'],
      status: 'failed',
    });
  });

  it('throws for transient Firebase failures', async () => {
    sendEachForMulticast.mockResolvedValue({
      successCount: 0,
      failureCount: 1,
      responses: [
        {
          success: false,
          error: {
            code: 'messaging/server-unavailable',
            message: 'server unavailable',
          },
        },
      ],
    });

    const provider = new FirebasePushProvider(config as never, logger as never);

    await expect(
      provider.send({
        tokens: ['token-1'],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof FirebasePushError && error.retryable === true
      );
    });
  });

  it('marks network failures as retryable', async () => {
    sendEachForMulticast.mockRejectedValue(new Error('socket hang up'));

    const provider = new FirebasePushProvider(config as never, logger as never);

    await expect(
      provider.send({
        tokens: ['token-1'],
      }),
    ).rejects.toMatchObject({
      name: 'FirebasePushError',
      retryable: true,
    });
  });

  it('throws when no tokens are provided', async () => {
    const provider = new FirebasePushProvider(config as never, logger as never);

    await expect(
      provider.send({
        tokens: [],
      }),
    ).rejects.toMatchObject({
      name: 'FirebasePushError',
      retryable: false,
    });
  });

  it('throws when configuration is missing', async () => {
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw new Error('ENOENT');
    });

    const provider = new FirebasePushProvider(
      { firebaseServiceAccountPath: 'firebase/missing.json' } as never,
      logger as never,
    );

    await expect(
      provider.send({
        tokens: ['token-1'],
      }),
    ).rejects.toMatchObject({
      name: 'FirebasePushError',
      retryable: false,
    });
  });
});
