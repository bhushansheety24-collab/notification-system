/**
 * Stable, client-facing error codes.
 *
 * Codes are part of the API contract: clients branch on them instead of
 * parsing human-readable messages.
 */
export enum ErrorCode {
  BadRequest = 'BAD_REQUEST',
  ValidationFailed = 'VALIDATION_FAILED',
  Unauthorized = 'UNAUTHORIZED',
  Forbidden = 'FORBIDDEN',
  NotFound = 'NOT_FOUND',
  UserNotFound = 'USER_NOT_FOUND',
  NotificationNotFound = 'NOTIFICATION_NOT_FOUND',
  DeliveryNotFound = 'DELIVERY_NOT_FOUND',
  IdempotencyKeyMismatch = 'IDEMPOTENCY_KEY_MISMATCH',
  IdempotencyKeyRequired = 'IDEMPOTENCY_KEY_REQUIRED',
  DeadLetterNotFound = 'DEAD_LETTER_NOT_FOUND',
  DeadLetterAlreadyReplayed = 'DEAD_LETTER_ALREADY_REPLAYED',
  DeadLetterNotReplayable = 'DEAD_LETTER_NOT_REPLAYABLE',
  DeliveryNotRetryable = 'DELIVERY_NOT_RETRYABLE',
  DeliveryRetryInProgress = 'DELIVERY_RETRY_IN_PROGRESS',
  NoRetryableDeliveries = 'NO_RETRYABLE_DELIVERIES',
  Conflict = 'CONFLICT',
  UnprocessableEntity = 'UNPROCESSABLE_ENTITY',
  TooManyRequests = 'TOO_MANY_REQUESTS',
  QueueUnavailable = 'QUEUE_UNAVAILABLE',
  InternalServerError = 'INTERNAL_SERVER_ERROR',
  ServiceUnavailable = 'SERVICE_UNAVAILABLE',
}

/**
 * Shape of every error response produced by the global exception filter.
 */
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId: string;
    timestamp: string;
    path: string;
  };
}
