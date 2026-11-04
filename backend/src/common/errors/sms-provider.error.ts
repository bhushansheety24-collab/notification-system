/**
 * Error thrown by an SMS provider adapter.
 *
 * `retryable` lets the worker distinguish transient failures from permanent
 * ones without coupling the adapter to BullMQ.
 */
export class SmsProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
    readonly providerCode?: number,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'SmsProviderError';

    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}
