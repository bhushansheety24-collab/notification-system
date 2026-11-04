import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppLogger } from '../../common/logger/app.logger.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import type { RedisConnectionFactory } from '../queue/redis/redis-connection.factory.js';
import { RateLimitGuard } from './rate-limit.guard.js';

describe('RateLimitGuard', () => {
  const redis = {
    incr: vi.fn(),
    expire: vi.fn(),
    ttl: vi.fn(),
  };

  const redisConnections = {
    create: vi.fn(() => redis),
  } as unknown as RedisConnectionFactory;

  const config = {
    rateLimitEnabled: true,
    rateLimitWindowSeconds: 60,
    rateLimitUserMaxRequests: 2,
    rateLimitChannelMaxRequests: 10,
  } as unknown as AppConfigService;

  const logger = {
    warn: vi.fn(),
  } as unknown as AppLogger;

  let guard: RateLimitGuard;

  beforeEach(() => {
    vi.clearAllMocks();
    guard = new RateLimitGuard(config, redisConnections, logger);
    redis.incr.mockResolvedValue(1);
    redis.expire.mockResolvedValue(1);
  });

  function context(body: Record<string, unknown>) {
    const responseHeaders: Record<string, string> = {};
    const response = {
      setHeader: (name: string, value: string) => {
        responseHeaders[name] = value;
      },
    };

    const request = { body };

    return {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
      responseHeaders,
    } as never;
  }

  it('allows requests below the configured limit', async () => {
    const ctx = context({ userId: 'user-1', channels: ['EMAIL'] });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(redis.incr).toHaveBeenCalledTimes(2);
  });

  it('rejects requests above the user limit with 429', async () => {
    redis.incr.mockResolvedValue(3);

    const ctx = context({ userId: 'user-1', channels: ['EMAIL'] });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(HttpException);

    try {
      await guard.canActivate(ctx);
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(429);
    }
  });

  it('fails open when Redis is unavailable', async () => {
    redis.incr.mockRejectedValue(new Error('Redis down'));

    const ctx = context({ userId: 'user-1', channels: ['EMAIL'] });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});
