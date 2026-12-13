import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

// ESM module mocks must be registered before the module under test is
// imported, so the imports below are dynamic.
jest.unstable_mockModule('twilio', () => ({
  default: jest.fn<AnyFn>(),
}));

const { default: twilio } = await import('twilio');
const { TwilioSmsProvider } = await import('./twilio-sms.provider.js');
const { SmsProviderError } = await import(
  '../../../common/errors/sms-provider.error.js'
);

describe('TwilioSmsProvider', () => {
  const config = {
    twilioAccountSid: 'AC123',
    twilioAuthToken: 'auth-token',
    twilioFromNumber: '+15005550006',
  };

  const logger = {
    log: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
  };

  let createMock: jest.Mock<AnyFn>;

  beforeEach(() => {
    createMock = jest.fn<AnyFn>();
    jest.mocked(twilio).mockImplementation(
      (() => ({ messages: { create: createMock } })) as never,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('sends an SMS and maps queued to accepted', async () => {
    createMock.mockResolvedValue({
      sid: 'SM123',
      status: 'queued',
    });

    const provider = new TwilioSmsProvider(config as never, logger as never);

    const result = await provider.send({
      to: '+15551234567',
      body: 'Hello',
    });

    expect(result).toEqual({
      provider: 'twilio',
      messageId: 'SM123',
      status: 'accepted',
    });
    expect(createMock).toHaveBeenCalledWith({
      to: '+15551234567',
      from: '+15005550006',
      body: 'Hello',
    });
  });

  it('maps delivered to delivered', async () => {
    createMock.mockResolvedValue({
      sid: 'SM123',
      status: 'delivered',
    });

    const provider = new TwilioSmsProvider(config as never, logger as never);

    const result = await provider.send({
      to: '+15551234567',
      body: 'Hello',
    });

    expect(result.status).toBe('delivered');
  });

  it('throws for a failed Twilio status', async () => {
    createMock.mockResolvedValue({
      sid: 'SM123',
      status: 'failed',
    });

    const provider = new TwilioSmsProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: '+15551234567',
        body: 'Hello',
      }),
    ).rejects.toMatchObject({
      name: 'SmsProviderError',
      retryable: false,
    });
  });

  it('rejects invalid recipient phone numbers', async () => {
    const provider = new TwilioSmsProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: '5551234567',
        body: 'Hello',
      }),
    ).rejects.toMatchObject({
      name: 'SmsProviderError',
      retryable: false,
    });
  });

  it('throws when configuration is missing', async () => {
    const provider = new TwilioSmsProvider(
      { ...config, twilioAccountSid: '' } as never,
      logger as never,
    );

    await expect(
      provider.send({
        to: '+15551234567',
        body: 'Hello',
      }),
    ).rejects.toMatchObject({
      name: 'SmsProviderError',
      retryable: false,
    });
  });

  it('marks 429 responses as retryable', async () => {
    createMock.mockRejectedValue({
      message: 'rate limited',
      status: 429,
      code: 20429,
    });

    const provider = new TwilioSmsProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: '+15551234567',
        body: 'Hello',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof SmsProviderError &&
        error.retryable === true &&
        error.statusCode === 429
      );
    });
  });

  it('marks 401 responses as non-retryable', async () => {
    createMock.mockRejectedValue({
      message: 'unauthorized',
      status: 401,
      code: 20003,
    });

    const provider = new TwilioSmsProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: '+15551234567',
        body: 'Hello',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof SmsProviderError &&
        error.retryable === false &&
        error.statusCode === 401
      );
    });
  });

  it('marks network failures as retryable', async () => {
    createMock.mockRejectedValue(new Error('socket hang up'));

    const provider = new TwilioSmsProvider(config as never, logger as never);

    await expect(
      provider.send({
        to: '+15551234567',
        body: 'Hello',
      }),
    ).rejects.toMatchObject({
      name: 'SmsProviderError',
      retryable: true,
    });
  });
});
