import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppConfigService } from '../../config/app-config.service.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { RedisConnectionFactory } from '../queue/redis/redis-connection.factory.js';
import type { HealthResponse } from './health.types.js';

/**
 * Liveness and readiness data for the API process.
 */
@Injectable()
export class HealthService {
  constructor(
    private readonly config: AppConfigService,
    private readonly prisma: PrismaService,
    private readonly redisConnections: RedisConnectionFactory,
  ) {}

  check(requestId: string): HealthResponse {
    return {
      status: 'ok',
      service: this.config.appName,
      version: this.config.version,
      environment: this.config.environment,
      uptimeSeconds: Number(process.uptime().toFixed(3)),
      timestamp: new Date().toISOString(),
      requestId,
      checks: {
        process: 'up',
      },
    };
  }

  async ready(requestId: string): Promise<HealthResponse> {
    const checks: Record<string, 'up' | 'down'> = { process: 'up' };

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.database = 'up';
    } catch {
      checks.database = 'down';
    }

    let redis: Redis | undefined;

    try {
      redis = this.redisConnections.create('notifyx-health', {
        maxRetriesPerRequest: 1,
      });
      await redis.connect();
      await redis.ping();
      checks.redis = 'up';
    } catch {
      checks.redis = 'down';
    } finally {
      try {
        redis?.disconnect();
      } catch {
        // Ignore cleanup failures during readiness checks.
      }
    }

    const status = Object.values(checks).every((value) => value === 'up')
      ? 'ok'
      : 'degraded';

    return {
      status,
      service: this.config.appName,
      version: this.config.version,
      environment: this.config.environment,
      uptimeSeconds: Number(process.uptime().toFixed(3)),
      timestamp: new Date().toISOString(),
      requestId,
      checks,
    };
  }
}
