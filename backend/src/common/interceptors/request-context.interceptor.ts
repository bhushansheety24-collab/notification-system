import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AppLogger } from '../logger/app.logger.js';
import {
  REQUEST_ID_HEADER,
  resolveRequestId,
} from '../middleware/request-id.middleware.js';
import type { RequestWithId } from '../types/request-with-id.js';

/**
 * Emits one structured access-log line per completed HTTP request and makes
 * sure the correlation id is echoed back to the caller.
 *
 * The id itself is assigned earlier by `requestIdMiddleware`; this interceptor
 * only falls back to generating one if the middleware was bypassed.
 */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  constructor(private readonly logger: AppLogger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithId>();
    const response = http.getResponse<Response>();

    const requestId = request.requestId ?? resolveRequestId(request);
    request.requestId = requestId;
    response.setHeader(REQUEST_ID_HEADER, requestId);

    const startedAt = process.hrtime.bigint();

    return next.handle().pipe(
      tap(() => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;

        this.logger.log({
          event: 'http.request.completed',
          requestId,
          method: request.method,
          path: request.originalUrl,
          statusCode: response.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        });
      }),
    );
  }
}
