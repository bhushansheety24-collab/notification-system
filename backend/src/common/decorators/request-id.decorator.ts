import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { RequestWithId } from '../types/request-with-id.js';

/**
 * Injects the correlation id assigned to the current request.
 *
 * Usage: `check(@RequestId() requestId: string)`
 */
export const RequestId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const request = context.switchToHttp().getRequest<RequestWithId>();
    return request.requestId ?? 'unknown';
  },
);
