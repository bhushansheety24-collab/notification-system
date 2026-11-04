import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { AppLogger } from '../../common/logger/app.logger.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';

const MAX_CONNECTION_ATTEMPTS = 5;
const CONNECTION_RETRY_DELAY_MS = 1500;

/**
 * Single, shared Prisma Client for the whole process.
 *
 * Prisma 7 is Rust-free: the client talks to PostgreSQL through a driver
 * adapter (`@prisma/adapter-pg`, backed by `pg`). The adapter owns the
 * connection pool, so pool sizing and timeouts are configured once here from
 * validated environment variables.
 *
 * Neon cold starts and pooled connections can drop the first request. The
 * startup check is therefore retried with a short linear backoff. The original
 * error is preserved and rethrown so callers see the real driver failure.
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(
    config: AppConfigService,
    private readonly logger: AppLogger,
  ) {
    super({
      adapter: new PrismaPg({
        connectionString: config.databaseUrl,
        max: config.databasePoolMax,
        connectionTimeoutMillis: config.databaseConnectionTimeoutMs,
        idleTimeoutMillis: config.databaseIdleTimeoutMs,
      }),
    });
  }

  async onModuleInit(): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_CONNECTION_ATTEMPTS; attempt += 1) {
      try {
        await this.$connect();
        await this.$queryRaw`SELECT 1`;

        this.logger.log(
          {
            event: 'database.connected',
            adapter: 'postgres',
            attempt,
          },
          PrismaService.name,
        );

        return;
      } catch (error) {
        lastError = error;

        await this.$disconnect().catch(() => undefined);

        const details = this.describeError(error);

        if (attempt < MAX_CONNECTION_ATTEMPTS) {
          this.logger.warn(
            {
              event: 'database.connection.retry',
              attempt,
              maxAttempts: MAX_CONNECTION_ATTEMPTS,
              nextRetryMs: CONNECTION_RETRY_DELAY_MS * attempt,
              ...details,
            },
            PrismaService.name,
          );

          await this.delay(CONNECTION_RETRY_DELAY_MS * attempt);
        } else {
          this.logger.error(
            {
              event: 'database.connection.failed',
              attempt,
              maxAttempts: MAX_CONNECTION_ATTEMPTS,
              ...details,
            },
            PrismaService.name,
          );
        }
      }
    }

    throw lastError;
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();

    this.logger.log(
      { event: 'database.disconnected', adapter: 'postgres' },
      PrismaService.name,
    );
  }

  private describeError(error: unknown): {
    name: string;
    message: string;
    code?: unknown;
    meta?: unknown;
    cause?: unknown;
  } {
    if (error instanceof Error) {
      const record = error as Error & {
        code?: unknown;
        meta?: unknown;
        cause?: unknown;
      };

      return {
        name: error.name,
        message: error.message,
        code: record.code,
        meta: record.meta,
        cause: record.cause,
      };
    }

    return {
      name: 'Error',
      message: String(error),
    };
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }
}
