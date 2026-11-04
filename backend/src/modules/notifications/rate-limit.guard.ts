import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Response } from 'express';
import { ErrorCode } from '../../common/errors/error-code.js';
import { AppLogger } from '../../common/logger/app.logger.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { RedisConnectionFactory } from '../queue/redis/redis-connection.factory.js';

interface RedisCounter {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
}

/**
 * Distributed fixed-window rate limiter.
 *
 * State lives in Redis, so every API instance shares the same counters. The
 * guard fails open if Redis is unavailable: rate limiting is a protection, not
 * a reason to make notification intake unavailable.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly config: AppConfigService,
    private readonly redisConnections: RedisConnectionFactory,
    private readonly logger: AppLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.config.rateLimitEnabled) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      body?: { userId?: string; channels?: string[] };
    }>();
    const response = context.switchToHttp().getResponse<Response>();

    const userId = request.body?.userId;
    const channels = Array.isArray(request.body?.channels)
      ? request.body.channels
      : [];

    if (!userId) {
      return true;
    }

    const redis = this.redisConnections.create('notifyx-rate-limit', {
      maxRetriesPerRequest: 1,
    }) as unknown as RedisCounter;

    const windowSeconds = this.config.rateLimitWindowSeconds;
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const keys = [
      {
        key: `notifyx:ratelimit:user:${userId}:${window}`,
        limit: this.config.rateLimitUserMaxRequests,
      },
      ...channels.map((channel) => ({
        key: `notifyx:ratelimit:channel:${channel}:${window}`,
        limit: this.config.rateLimitChannelMaxRequests,
      })),
    ];

    try {
      const counts = await Promise.all(
        keys.map(async ({ key }) => {
          const count = await redis.incr(key);
          if (count === 1) {
            await redis.expire(key, windowSeconds);
          }
          return count;
        }),
      );

      let exceededIndex = -1;

      for (let index = 0; index < keys.length; index += 1) {
        if (counts[index] > keys[index].limit) {
          exceededIndex = index;
          break;
        }
      }

      const primary = keys[0];
      const primaryCount = counts[0];
      const remaining = Math.max(0, primary.limit - primaryCount);
      const reset = (window + 1) * windowSeconds;

      response.setHeader('X-RateLimit-Limit', String(primary.limit));
      response.setHeader('X-RateLimit-Remaining', String(remaining));
      response.setHeader('X-RateLimit-Reset', String(reset));

      if (exceededIndex >= 0) {
        const exceeded = keys[exceededIndex];
        const retryAfter = Math.max(1, reset - Math.floor(Date.now() / 1000));

        response.setHeader('Retry-After', String(retryAfter));

        throw new HttpException(
          {
            code: ErrorCode.TooManyRequests,
            message: 'Rate limit exceeded',
            details: {
              limit: exceeded.limit,
              windowSeconds,
            },
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      return true;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }

      this.logger.warn({
        event: 'rate-limit.redis.unavailable',
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { message: String(error) },
      });

      return true;
    }
  }
}
