import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { AppLogger } from './../src/common/logger/app.logger.js';
import { PrismaService } from './../src/infrastructure/prisma/prisma.service.js';

const silentLogger = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};

// The HTTP suite is hermetic: it does not require a running PostgreSQL.
// Prisma is replaced with a stub whose lifecycle hooks are no-ops.
const prismaStub = {
  $connect: async () => undefined,
  $disconnect: async () => undefined,
  $queryRaw: async () => [],
};

describe('NotifyX API (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AppLogger)
      .useValue(silentLogger)
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useLogger(false);
    configureApp(app);

    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/v1/health returns the service status', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);

    expect(response.body).toMatchObject({
      status: 'ok',
      service: 'notifyx-api',
      checks: { process: 'up' },
    });
    expect(response.body.requestId).toEqual(expect.any(String));
    expect(response.headers['x-request-id']).toEqual(
      expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/),
    );
  });

  it('propagates a caller-provided request id', async () => {
    const requestId = 'e2e-request-id-0001';

    const response = await request(app.getHttpServer())
      .get('/api/v1/health')
      .set('x-request-id', requestId)
      .expect(200);

    expect(response.body.requestId).toBe(requestId);
    expect(response.headers['x-request-id']).toBe(requestId);
  });

  it('returns a structured error envelope for unknown routes', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/does-not-exist')
      .expect(404);

    expect(response.body).toMatchObject({
      error: {
        code: 'NOT_FOUND',
        path: '/api/v1/does-not-exist',
      },
    });
    expect(response.body.error.requestId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    expect(response.body.error.timestamp).toEqual(expect.any(String));
  });
});
