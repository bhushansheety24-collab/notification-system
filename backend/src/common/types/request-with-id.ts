import type { Request } from 'express';

/**
 * Express request enriched by `RequestContextInterceptor`.
 */
export interface RequestWithId extends Request {
  requestId?: string;
}
