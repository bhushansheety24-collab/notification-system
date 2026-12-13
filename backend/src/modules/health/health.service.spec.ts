import { describe, expect, it } from '@jest/globals';
import type { AppConfigService } from '../../config/app-config.service.js';
import { HealthService } from './health.service.js';

const config = {
  appName: 'notifyx-api',
  version: '0.1.0',
  environment: 'test',
} as unknown as AppConfigService;

const prisma = {
  $queryRaw: async () => [{ '?column?': 1 }],
} as unknown as import('../../infrastructure/prisma/prisma.service.js').PrismaService;

const redisConnections = {
  create: () => ({
    connect: async () => undefined,
    ping: async () => 'PONG',
    disconnect: () => undefined,
  }),
} as unknown as import('../queue/redis/redis-connection.factory.js').RedisConnectionFactory;

describe('HealthService', () => {
  it('reports the process as healthy', () => {
    const service = new HealthService(config, prisma, redisConnections);
    const result = service.check('test-request-id');

    expect(result).toMatchObject({
      status: 'ok',
      service: 'notifyx-api',
      version: '0.1.0',
      environment: 'test',
      requestId: 'test-request-id',
      checks: { process: 'up' },
    });
    expect(result.uptimeSeconds).toBeGreaterThan(0);
  });
});
