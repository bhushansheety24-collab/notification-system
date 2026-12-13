import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

// ESM module mocks must be registered before the module under test is
// imported, so the imports below are dynamic.
// Only `readFileSync` is replaced; the rest of `fs` stays real because other
// modules (loaded transitively) depend on it.
const realFs = await import('node:fs');
const mockReadFileSync = jest.fn<AnyFn>(() =>
  JSON.stringify({
    project_id: 'project-id',
    client_email: 'firebase@example.com',
    private_key: '-----BEGIN PRIVATE KEY-----\\nKEY\\n-----END PRIVATE KEY-----',
  }),
);

jest.unstable_mockModule('node:fs', () => ({
  ...realFs,
  default: { ...realFs.default, readFileSync: mockReadFileSync },
  readFileSync: mockReadFileSync,
}));

jest.unstable_mockModule('firebase-admin/app', () => ({
  getApps: jest.fn<AnyFn>(() => []),
  getApp: jest.fn<AnyFn>(),
  initializeApp: jest.fn<AnyFn>(() => ({})),
  cert: jest.fn<AnyFn>(() => ({})),
}));

jest.unstable_mockModule('firebase-admin/messaging', () => ({
  getMessaging: jest.fn<AnyFn>(),
}));

const { getApps } = await import('firebase-admin/app');
const { getMessaging } = await import('firebase-admin/messaging');
const { readFileSync } = await import('node:fs');
const { FirebasePushProvider } = await import('./firebase-push.provider.js');
const { FirebasePushError } = await import(
  '../../../common/errors/firebase-push.error.js'
);

describe('FirebasePushProvider', () => {
  const config = {
    firebaseServiceAccountPath: 'firebase/service-account.json',
  };

  const logger = {
    log: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
  };

  let sendEachForMulticast: jest.Mock<AnyFn>;

  beforeEach(() => {
    sendEachForMulticast = jest.fn<AnyFn>();
    jest.mocked(getApps).mockReturnValue([] as never);
    jest.mocked(getMessaging).mockReturnValue({
      sendEachForMulticast,
    } as never);
  });

  afterEach(() => {
    jest.clearAllMocks();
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
    jest.mocked(readFileSync).mockImplementationOnce(() => {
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
