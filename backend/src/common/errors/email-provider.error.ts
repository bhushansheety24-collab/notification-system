/**
 * Error thrown by an email provider adapter.
 *
 * `retryable` lets the worker distinguish transient failures (network, rate
 * limit, 5xx) from permanent ones (authentication, validation) without
 * coupling the adapter to BullMQ's `UnrecoverableError`.
 */
export class EmailProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'EmailProviderError';

    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}
