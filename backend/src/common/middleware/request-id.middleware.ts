import { randomUUID } from 'node:crypto';
import type { NextFunction, Response } from 'express';
import type { RequestWithId } from '../types/request-with-id.js';

export const REQUEST_ID_HEADER = 'x-request-id';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Reuses a well-formed caller-supplied request id, otherwise mints one.
 */
export function resolveRequestId(request: RequestWithId): string {
  const header = request.headers[REQUEST_ID_HEADER];
  const candidate = Array.isArray(header) ? header[0] : header;

  return candidate && REQUEST_ID_PATTERN.test(candidate)
    ? candidate
    : randomUUID();
}

/**
 * Express middleware that runs before routing, so even unmatched routes and
 * failures thrown by the router itself carry a correlation id.
 */
export function requestIdMiddleware(
  request: RequestWithId,
  response: Response,
  next: NextFunction,
): void {
  const requestId = request.requestId ?? resolveRequestId(request);

  request.requestId = requestId;
  response.setHeader(REQUEST_ID_HEADER, requestId);

  next();
}
