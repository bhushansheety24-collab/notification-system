export class FirebasePushError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
    readonly providerCode?: string,
    readonly invalidTokens: string[] = [],
    cause?: unknown,
  ) {
    super(message);
    this.name = 'FirebasePushError';

    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}
