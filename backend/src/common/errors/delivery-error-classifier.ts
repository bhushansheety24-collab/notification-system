import { UnrecoverableError } from 'bullmq';

interface RetryableErrorLike {
  retryable?: unknown;
  statusCode?: unknown;
  status?: unknown;
  response?: { status?: unknown };
}

/**
 * Classifies a delivery failure as permanent (do not retry) or transient.
 *
 * Provider adapters are the source of truth: every provider error exposes a
 * `retryable` flag derived from its HTTP status/error code. Generic failures
 * default to transient, because timeouts and network errors usually are. A
 * raw HTTP 4xx (except timeout/rate-limit codes) is treated as permanent even
 * when it did not come from one of our typed provider errors.
 */
export function isPermanentDeliveryFailure(error: unknown): boolean {
  if (error instanceof UnrecoverableError) {
    return true;
  }

  if (isObject(error)) {
    if (error.retryable === false) {
      return true;
    }

    if (error.retryable === true) {
      return false;
    }
  }

  const statusCode = statusCodeOf(error);

  if (statusCode === undefined) {
    return false;
  }

  return (
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 408 &&
    statusCode !== 425 &&
    statusCode !== 429
  );
}

/**
 * Compact, log-safe description of an unknown error.
 *
 * It intentionally does not serialize the full error object: provider errors
 * can include request data and credentials in non-enumerable properties.
 */
export function describeDeliveryError(error: unknown): {
  name: string;
  message: string;
  retryable: boolean;
  statusCode?: number;
} {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = statusCodeOf(error);

  return {
    name,
    message: message.slice(0, 2_000),
    retryable: !isPermanentDeliveryFailure(error),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function statusCodeOf(error: unknown): number | undefined {
  if (!isObject(error)) {
    return undefined;
  }

  const values = [
    error.statusCode,
    error.status,
    error.response?.status,
  ];

  for (const value of values) {
    if (typeof value === 'number' && Number.isInteger(value)) {
      return value;
    }
  }

  return undefined;
}

function isObject(value: unknown): value is RetryableErrorLike {
  return typeof value === 'object' && value !== null;
}
