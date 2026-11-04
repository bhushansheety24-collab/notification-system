import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Resend } from 'resend';
import { ResendEmailProvider } from './resend-email.provider.js';
import { EmailProviderError } from '../../../common/errors/email-provider.error.js';

vi.mock('resend', () => ({
  Resend: vi.fn(),
}));

describe('ResendEmailProvider', () => {
  const config = {
    resendApiKey: 're_test_key',
    emailFrom: 'NotifyX <notifications@example.com>',
    resendApiUrl: 'https://api.resend.com/emails',
  };

  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  let sendMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendMock = vi.fn();
    vi.mocked(Resend).mockImplementation(function (this: any) {
      this.emails = { send: sendMock };
      return this;
    } as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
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
    expect(sendMock).toHaveBeenCalledOnce();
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
