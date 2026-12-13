import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AppLogger } from '../../common/logger/app.logger.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import type { RedisConnectionFactory } from '../queue/redis/redis-connection.factory.js';
import { RateLimitGuard } from './rate-limit.guard.js';

// Untyped mocks accept any arguments and return values, as in Vitest.
type AnyFn = (...args: any[]) => any;

describe('RateLimitGuard', () => {
  const redis = {
    incr: jest.fn<AnyFn>(),
    expire: jest.fn<AnyFn>(),
    ttl: jest.fn<AnyFn>(),
  };

  const redisConnections = {
    create: jest.fn<AnyFn>(() => redis),
  } as unknown as RedisConnectionFactory;

  const config = {
    rateLimitEnabled: true,
    rateLimitWindowSeconds: 60,
    rateLimitUserMaxRequests: 2,
    rateLimitChannelMaxRequests: 10,
  } as unknown as AppConfigService;

  const logger = {
    warn: jest.fn<AnyFn>(),
  } as unknown as AppLogger;

  let guard: RateLimitGuard;

  beforeEach(() => {
    jest.clearAllMocks();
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

  it('sets the TTL only when a window counter is first created', async () => {
    redis.incr.mockResolvedValueOnce(1).mockResolvedValueOnce(5);

    await guard.canActivate(context({ userId: 'user-1', channels: ['EMAIL'] }));

    // user key was new (count 1) -> expire; channel key already existed -> no expire.
    expect(redis.expire).toHaveBeenCalledTimes(1);
    expect(redis.expire).toHaveBeenCalledWith(
      expect.stringMatching(/^notifyx:ratelimit:user:user-1:\d+$/),
      60,
    );
  });

  it('exposes X-RateLimit-* headers on allowed requests', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:30Z') });
    redis.incr.mockResolvedValue(1);
    const ctx = context({ userId: 'user-1' }) as unknown as {
      responseHeaders: Record<string, string>;
    };

    try {
      await guard.canActivate(ctx as never);
    } finally {
      jest.useRealTimers();
    }

    const windowEnd = Math.floor(Date.parse('2026-01-01T00:01:00Z') / 1000);
    expect(ctx.responseHeaders).toEqual({
      'X-RateLimit-Limit': '2',
      'X-RateLimit-Remaining': '1',
      'X-RateLimit-Reset': String(windowEnd),
    });
  });

  it('rejects when a per-channel limit is exceeded even if the user is under limit', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:30Z') });
    // user counter = 1 (ok), SMS channel counter = 11 (> 10)
    redis.incr.mockResolvedValueOnce(1).mockResolvedValueOnce(11);
    const ctx = context({ userId: 'user-1', channels: ['SMS'] }) as unknown as {
      responseHeaders: Record<string, string>;
    };

    let error: HttpException | undefined;
    try {
      await guard.canActivate(ctx as never);
    } catch (caught) {
      error = caught as HttpException;
    } finally {
      jest.useRealTimers();
    }

    expect(error?.getStatus()).toBe(429);
    expect(error?.getResponse()).toMatchObject({
      message: 'Rate limit exceeded',
      details: { limit: 10, windowSeconds: 60 },
    });
    // 30 seconds left in the 60-second window.
    expect(ctx.responseHeaders['Retry-After']).toBe('30');
  });

  it('logs a warning when failing open', async () => {
    redis.incr.mockRejectedValue(new Error('Redis down'));

    await guard.canActivate(context({ userId: 'user-1' }));

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'rate-limit.redis.unavailable' }),
    );
  });

  it('does not touch Redis for requests without a userId', async () => {
    await expect(guard.canActivate(context({}))).resolves.toBe(true);
    expect(redisConnections.create).not.toHaveBeenCalled();
  });

  it('is a no-op when rate limiting is disabled', async () => {
    const disabled = new RateLimitGuard(
      { ...config, rateLimitEnabled: false } as unknown as AppConfigService,
      redisConnections,
      logger,
    );

    await expect(
      disabled.canActivate(context({ userId: 'user-1' })),
    ).resolves.toBe(true);
    expect(redis.incr).not.toHaveBeenCalled();
  });
});
