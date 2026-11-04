import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { ErrorCode } from '../errors/error-code.js';
import { AppConfigService } from '../../config/app-config.service.js';

/**
 * Shared-token guard for dashboard/admin endpoints.
 *
 * A dedicated user identity provider is not part of NotifyX yet. When
 * `ADMIN_API_TOKEN` is configured, callers must send it as a bearer token or
 * `x-api-key`. Leaving it unset keeps local development and tests usable.
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.adminApiToken;

    if (!expected) {
      if (this.config.isProduction) {
        throw new UnauthorizedException({
          code: ErrorCode.Unauthorized,
          message: 'ADMIN_API_TOKEN must be configured in production',
        });
      }

      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const authorization = request.headers.authorization;
    const apiKey = request.headers['x-api-key'];
    const supplied = this.extractToken(authorization, apiKey);

    if (!supplied || !this.safeEqual(supplied, expected)) {
      throw new UnauthorizedException({
        code: ErrorCode.Unauthorized,
        message: 'A valid admin API token is required',
      });
    }

    return true;
  }

  private extractToken(
    authorization: string | undefined,
    apiKey: string | string[] | undefined,
  ): string | undefined {
    if (authorization?.startsWith('Bearer ')) {
      return authorization.slice('Bearer '.length).trim();
    }

    if (Array.isArray(apiKey)) {
      return apiKey[0];
    }

    return apiKey;
  }

  private safeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);

    if (leftBuffer.length !== rightBuffer.length) {
      return false;
    }

    return timingSafeEqual(leftBuffer, rightBuffer);
  }
}
