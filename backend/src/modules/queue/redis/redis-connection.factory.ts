import { Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { AppConfigService } from '../../../config/app-config.service.js';

export interface RedisConnectionOptions {
  /**
   * BullMQ workers require `null` so a blocking command can wait through a
   * reconnect. Producers should use a finite value so an unreachable Redis
   * fails the HTTP request instead of hanging it.
   */
  maxRetriesPerRequest?: number | null;
}

function describeRedisError(error: unknown): {
  name: string;
  message: string;
  code?: unknown;
  address?: unknown;
  port?: unknown;
  innerErrors?: Array<{
    name: string;
    message: string;
    code?: unknown;
    address?: unknown;
    port?: unknown;
  }>;
} {
  if (!(error instanceof Error)) {
    return { name: 'Error', message: String(error) };
  }

  const record = error as Error & {
    code?: unknown;
    address?: unknown;
    port?: unknown;
    errors?: unknown[];
  };

  const innerErrors = Array.isArray(record.errors)
    ? record.errors.map((inner) => {
        if (inner instanceof Error) {
          const innerRecord = inner as Error & {
            code?: unknown;
            address?: unknown;
            port?: unknown;
          };

          return {
            name: inner.name,
            message: inner.message,
            code: innerRecord.code,
            address: innerRecord.address,
            port: innerRecord.port,
          };
        }

        return {
          name: 'Error',
          message: String(inner),
        };
      })
    : undefined;

  return {
    name: error.name,
    message: error.message,
    code: record.code,
    address: record.address,
    port: record.port,
    ...(innerErrors && innerErrors.length > 0 ? { innerErrors } : {}),
  };
}

/**
 * Creates isolated Redis connections for BullMQ.
 *
 * `lazyConnect` keeps the API process from opening a connection until the
 * first job is actually produced. A capped retry strategy avoids reconnect
 * spam while still recovering from temporary Redis outages.
 */
@Injectable()
export class RedisConnectionFactory {
  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
  ) {}

  create(
    clientName: string,
    options: RedisConnectionOptions = {},
  ): Redis {
    const client = new Redis(this.config.redisUrl, {
      connectionName: clientName,
      maxRetriesPerRequest: options.maxRetriesPerRequest ?? null,
      enableReadyCheck: false,
      lazyConnect: true,
      connectTimeout: this.config.redisConnectTimeoutMs,
      retryStrategy: (times: number) =>
        Math.min(times * 200, 2000),
    });

    client.on('error', (error: Error) => {
      this.logger.error({
        event: 'redis.error',
        clientName,
        error: describeRedisError(error),
      });
    });

    return client;
  }
}
