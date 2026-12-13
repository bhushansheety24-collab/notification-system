import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

// ESM module mocks must be registered before the module under test is
// imported, so the imports below are dynamic.
jest.unstable_mockModule('resend', () => ({
  Resend: jest.fn<AnyFn>(),
}));

const { Resend } = await import('resend');
const { ResendEmailProvider } = await import('./resend-email.provider.js');
const { EmailProviderError } = await import(
  '../../../common/errors/email-provider.error.js'
);

describe('ResendEmailProvider', () => {
  const config = {
    resendApiKey: 're_test_key',
    emailFrom: 'NotifyX <notifications@example.com>',
    resendApiUrl: 'https://api.resend.com/emails',
  };

  const logger = {
    log: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
  };

  let sendMock: jest.Mock<AnyFn>;

  beforeEach(() => {
    sendMock = jest.fn<AnyFn>();
    jest.mocked(Resend).mockImplementation(function (this: any) {
      this.emails = { send: sendMock };
      return this;
    } as never);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('sends an email and returns the Resend message id', async () => {
    sendMock.mockResolvedValue({
      data: { id: 'msg_123' },
      error: null,
    });

    const provider = new ResendEmailProvider(config as never, logger as never);

    const result = await provider.send({
      to: 'user@example.com',
      subject: 'Order confirmed',
      html: '<p>Hello</p>',
      text: 'Hello',
    });

    expect(result).toEqual({ provider: 'resend', messageId: 'msg_123' });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'NotifyX <notifications@example.com>',
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
        text: 'Hello',
      }),
    );
  });

  it('uses message.from when provided', async () => {
    sendMock.mockResolvedValue({
      data: { id: 'msg_456' },
      error: null,
    });

    const provider = new ResendEmailProvider(config as never, logger as never);

    await provider.send({
      from: 'Custom <custom@example.com>',
      to: 'user@example.com',
      subject: 'Order confirmed',
      html: '<p>Hello</p>',
    });

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'Custom <custom@example.com>',
      }),
    );
  });

  it('throws when the API key is missing', async () => {
    const provider = new ResendEmailProvider(
      { ...config, resendApiKey: '' } as never,
      logger as never,
    );

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
      }),
    ).rejects.toMatchObject({
      name: 'EmailProviderError',
      retryable: false,
    });
  });

  it('marks rate-limit responses as retryable', async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { message: 'rate limited', statusCode: 429 },
    });

    const provider = new ResendEmailProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof EmailProviderError &&
        error.retryable === true &&
        error.statusCode === 429
      );
    });
  });

  it('marks authentication responses as non-retryable', async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { message: 'unauthorized', statusCode: 401 },
    });

    const provider = new ResendEmailProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof EmailProviderError &&
        error.retryable === false &&
        error.statusCode === 401
      );
    });
  });

  it('marks network failures as retryable', async () => {
    sendMock.mockRejectedValue(new Error('socket hang up'));

    const provider = new ResendEmailProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
      }),
    ).rejects.toMatchObject({
      name: 'EmailProviderError',
      retryable: true,
    });
  });

  it('rejects a response without a message id', async () => {
    sendMock.mockResolvedValue({
      data: {},
      error: null,
    });

    const provider = new ResendEmailProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: 'user@example.com',
        subject: 'Order confirmed',
        html: '<p>Hello</p>',
      }),
    ).rejects.toMatchObject({
      name: 'EmailProviderError',
      retryable: false,
    });
  });
});
