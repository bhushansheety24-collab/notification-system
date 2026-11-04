import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ErrorCode } from '../../../common/errors/error-code.js';
import { AppConfigService } from '../../../config/app-config.service.js';

export const DEAD_LETTER_REPLAY_HEADER = 'x-dlq-replay-token';

/**
 * Small operator guard for the replay endpoint.
 *
 * The API currently has no user authentication layer. Replaying a failed
 * provider call is an operational action, so when
 * `DEAD_LETTER_REPLAY_TOKEN` is configured the caller must send the matching
 * token. Leaving it unset keeps local development usable without weakening a
 * deployment that has configured the token.
 */
@Injectable()
export class DeadLetterReplayGuard implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.deadLetterReplayToken;

    if (!expected) {
      if (this.config.isProduction) {
        throw new ForbiddenException({
          code: ErrorCode.Forbidden,
          message: 'DEAD_LETTER_REPLAY_TOKEN must be configured in production',
        });
      }

      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers[DEAD_LETTER_REPLAY_HEADER];
    const supplied = Array.isArray(header) ? header[0] : header;

    if (supplied === expected) {
      return true;
    }

    throw new ForbiddenException({
      code: ErrorCode.Forbidden,
      message: 'Dead-letter replay token is missing or invalid',
    });
  }
}
