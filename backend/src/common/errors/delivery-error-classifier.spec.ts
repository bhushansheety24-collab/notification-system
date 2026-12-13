import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from '@jest/globals';
import { EmailProviderError } from './email-provider.error.js';
import {
  describeDeliveryError,
  isPermanentDeliveryFailure,
} from './delivery-error-classifier.js';

describe('delivery-error-classifier', () => {
  it('treats UnrecoverableError as permanent', () => {
    expect(isPermanentDeliveryFailure(new UnrecoverableError('no token'))).toBe(
      true,
    );
  });

  it('respects provider retryable flags', () => {
    expect(
      isPermanentDeliveryFailure(
        new EmailProviderError('invalid recipient', false, 400),
      ),
    ).toBe(true);

    expect(
      isPermanentDeliveryFailure(
        new EmailProviderError('rate limited', true, 429),
      ),
    ).toBe(false);
  });

  it('treats raw 4xx as permanent except timeout and rate limit', () => {
    expect(isPermanentDeliveryFailure({ statusCode: 422 })).toBe(true);
    expect(isPermanentDeliveryFailure({ statusCode: 408 })).toBe(false);
    expect(isPermanentDeliveryFailure({ statusCode: 429 })).toBe(false);
  });

  it('defaults unknown and 5xx failures to retryable', () => {
    expect(isPermanentDeliveryFailure(new Error('timeout'))).toBe(false);
    expect(isPermanentDeliveryFailure({ statusCode: 503 })).toBe(false);
  });

  it('describes errors without leaking extra fields', () => {
    const description = describeDeliveryError(
      new EmailProviderError('bad request', false, 400),
    );

    expect(description).toMatchObject({
      name: 'EmailProviderError',
      message: 'bad request',
      retryable: false,
      statusCode: 400,
    });
  });
});
