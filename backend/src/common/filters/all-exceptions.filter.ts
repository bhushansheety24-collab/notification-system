import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import {
  type ApiErrorResponse,
  ErrorCode,
} from '../errors/error-code.js';
import { AppLogger } from '../logger/app.logger.js';
import type { RequestWithId } from '../types/request-with-id.js';

interface NormalizedException {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

/**
 * Catch-all exception filter.
 *
 * Guarantees a single error envelope for every failure — validation errors,
 * deliberate `HttpException`s, unknown routes and unexpected crashes alike.
 *
 *   4xx  → warn  (no stack trace, expected client behaviour)
 *   5xx  → error (stack trace, never leaked to the client)
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly logger: AppLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.adapterHost;
    const context = host.switchToHttp();
    const request = context.getRequest<RequestWithId>();
    const response = context.getResponse();

    const normalized = this.normalize(exception);
    const requestId = request.requestId ?? 'unknown';
    const path = request.originalUrl ?? request.url;

    const body: ApiErrorResponse = {
      error: {
        code: normalized.code,
        message: normalized.message,
        ...(normalized.details !== undefined
          ? { details: normalized.details }
          : {}),
        requestId,
        timestamp: new Date().toISOString(),
        path,
      },
    };

    const logPayload = {
      event: 'http.request.failed',
      requestId,
      method: request.method,
      path,
      statusCode: normalized.status,
      code: normalized.code,
      error: this.describe(
        exception,
        normalized.status >= HttpStatus.INTERNAL_SERVER_ERROR,
      ),
    };

    if (normalized.status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(logPayload);
    } else {
      this.logger.warn(logPayload);
    }

    httpAdapter.reply(response, body, normalized.status);
  }

  private normalize(exception: unknown): NormalizedException {
    if (!(exception instanceof HttpException)) {
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        code: ErrorCode.InternalServerError,
        message: 'Internal server error',
      };
    }

    const status = exception.getStatus();
    const payload = exception.getResponse();

    let code = this.codeForStatus(status);
    let message = this.messageForStatus(status);
    let details: unknown;

    if (typeof payload === 'string') {
      message = payload;
    } else if (payload !== null && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;

      if (Array.isArray(record.message)) {
        // ValidationPipe produces { message: string[], error, statusCode }.
        code = ErrorCode.ValidationFailed;
        message = 'Request validation failed';
        details = record.message;
      } else if (typeof record.message === 'string') {
        message = record.message;
      }

      if (typeof record.code === 'string') {
        code = record.code;
      }

      // Deliberate exceptions can attach machine-readable context, e.g. the
      // channels that blocked a retry request.
      if (record.details !== undefined) {
        details = record.details;
      }
    }

    return { status, code, message, details };
  }

  private codeForStatus(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return ErrorCode.BadRequest;
      case HttpStatus.UNAUTHORIZED:
        return ErrorCode.Unauthorized;
      case HttpStatus.FORBIDDEN:
        return ErrorCode.Forbidden;
      case HttpStatus.NOT_FOUND:
        return ErrorCode.NotFound;
      case HttpStatus.CONFLICT:
        return ErrorCode.Conflict;
      case HttpStatus.UNPROCESSABLE_ENTITY:
        return ErrorCode.UnprocessableEntity;
      case HttpStatus.TOO_MANY_REQUESTS:
        return ErrorCode.TooManyRequests;
      case HttpStatus.SERVICE_UNAVAILABLE:
        return ErrorCode.ServiceUnavailable;
      default:
        return `HTTP_${status}`;
    }
  }

  private messageForStatus(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'Bad request';
      case HttpStatus.UNAUTHORIZED:
        return 'Authentication required';
      case HttpStatus.FORBIDDEN:
        return 'Access denied';
      case HttpStatus.NOT_FOUND:
        return 'Resource not found';
      case HttpStatus.CONFLICT:
        return 'Resource conflict';
      case HttpStatus.UNPROCESSABLE_ENTITY:
        return 'Request could not be processed';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'Too many requests';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'Service temporarily unavailable';
      default:
        return 'Internal server error';
    }
  }

  private describe(
    exception: unknown,
    includeStack: boolean,
  ): Record<string, unknown> {
    if (exception instanceof Error) {
      return {
        name: exception.name,
        message: exception.message,
        // 4xx are expected client behaviour; only 5xx need a stack trace.
        ...(includeStack && exception.stack ? { stack: exception.stack } : {}),
      };
    }

    return { message: String(exception) };
  }
}
