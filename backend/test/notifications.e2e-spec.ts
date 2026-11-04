import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { AppLogger } from './../src/common/logger/app.logger.js';
import { PrismaService } from './../src/infrastructure/prisma/prisma.service.js';
import {
  AttemptStatus,
  NotificationChannel,
  NotificationStatus,
} from './../src/modules/notifications/notifications.enums.js';
import { NotificationQueueProducer } from './../src/modules/queue/producers/notification-queue.producer.js';
import { FakePrisma } from './support/fake-prisma.js';
import { FakeNotificationQueueProducer } from './support/fake-queue-producer.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_USER_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_NOTIFICATION_ID = '33333333-3333-4333-8333-333333333333';

const silentLogger = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    userId: USER_ID,
    eventType: 'ORDER_CONFIRMED',
    channels: ['EMAIL', 'SMS'],
    priority: 'HIGH',
    idempotencyKey: 'order-123-confirmation',
    payload: {
      orderId: '123',
      customerName: 'Test User',
    },
    ...overrides,
  };
}

describe('Notifications API (e2e)', () => {
  let app: INestApplication<App>;
  const fakePrisma = new FakePrisma();
  const fakeQueue = new FakeNotificationQueueProducer();

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AppLogger)
      .useValue(silentLogger)
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .overrideProvider(NotificationQueueProducer)
      .useValue(fakeQueue)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useLogger(false);
    configureApp(app);

    await app.init();
  });

  beforeEach(() => {
    fakePrisma.reset();
    fakePrisma.seedUser(USER_ID);
    fakeQueue.reset();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /api/v1/notifications accepts a multi-channel notification', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(202);

    expect(response.body).toMatchObject({
      data: {
        userId: USER_ID,
        eventType: 'ORDER_CONFIRMED',
        priority: 'HIGH',
        status: 'QUEUED',
        idempotencyKey: 'order-123-confirmation',
        payload: {
          orderId: '123',
          customerName: 'Test User',
        },
      },
      meta: { duplicate: false },
    });
    expect(response.body.data.deliveries).toHaveLength(2);
    expect(
      response.body.data.deliveries.map(
        (item: { channel: string; status: string }) => ({
          channel: item.channel,
          status: item.status,
        }),
      ),
    ).toEqual([
      { channel: 'EMAIL', status: 'QUEUED' },
      { channel: 'SMS', status: 'QUEUED' },
    ]);
    expect(fakePrisma.notifications).toHaveLength(1);
    expect(fakePrisma.deliveries).toHaveLength(2);
    expect(fakeQueue.enqueued).toHaveLength(1);
    expect(fakeQueue.enqueued[0].notification.id).toBe(
      response.body.data.id,
    );
    expect(
      fakeQueue.enqueued[0].deliveries.map((delivery) => delivery.channel),
    ).toEqual(['EMAIL', 'SMS']);
    expect(fakeQueue.enqueued[0].correlationId).toEqual(expect.any(String));
  });

  it('replays an idempotent request with 200 and the original notification', async () => {
    const first = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(202);

    const replay = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(200);

    expect(replay.body.data.id).toBe(first.body.data.id);
    expect(replay.body.meta).toEqual({ duplicate: true });
    expect(replay.body.data.status).toBe('QUEUED');
    expect(fakePrisma.notifications).toHaveLength(1);
    expect(fakePrisma.deliveries).toHaveLength(2);
    expect(fakeQueue.enqueued).toHaveLength(1);
  });

  it('rejects a notification for an unknown user', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ userId: UNKNOWN_USER_ID }))
      .expect(404);

    expect(response.body.error).toMatchObject({
      code: 'USER_NOT_FOUND',
      message: `User ${UNKNOWN_USER_ID} was not found`,
    });
  });

  it('rejects an unsupported channel through the validation pipe', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ channels: ['EMAIL', 'FAX'] }))
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual(expect.any(Array));
  });

  it('lists notifications with cursor pagination', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ idempotencyKey: 'order-1' }))
      .expect(202);
    await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ idempotencyKey: 'order-2' }))
      .expect(202);
    await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ idempotencyKey: 'order-3' }))
      .expect(202);

    const firstPage = await request(app.getHttpServer())
      .get('/api/v1/notifications?limit=2')
      .expect(200);

    expect(firstPage.body.data).toHaveLength(2);
    expect(firstPage.body.meta).toMatchObject({
      limit: 2,
      hasMore: true,
      nextCursor: expect.any(String),
    });

    const secondPage = await request(app.getHttpServer())
      .get(
        `/api/v1/notifications?limit=2&cursor=${firstPage.body.meta.nextCursor}`,
      )
      .expect(200);

    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.meta).toMatchObject({
      limit: 2,
      hasMore: false,
      nextCursor: null,
    });
  });

  it('gets a notification by id and returns 404 for an unknown id', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(202);

    const response = await request(app.getHttpServer())
      .get(`/api/v1/notifications/${created.body.data.id}`)
      .expect(200);

    expect(response.body.data.id).toBe(created.body.data.id);
    expect(response.body.data.deliveries).toHaveLength(2);

    const missing = await request(app.getHttpServer())
      .get(`/api/v1/notifications/${UNKNOWN_NOTIFICATION_ID}`)
      .expect(404);

    expect(missing.body.error.code).toBe('NOTIFICATION_NOT_FOUND');
  });

  it('returns delivery attempts with their channel', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(202);

    const notificationId = created.body.data.id as string;
    const emailDelivery = fakePrisma.deliveries.find(
      (delivery) =>
        delivery.notificationId === notificationId &&
        delivery.channel === NotificationChannel.EMAIL,
    );

    expect(emailDelivery).toBeDefined();
    fakePrisma.addAttempt(emailDelivery!.id, {
      provider: 'resend',
      attemptNumber: 1,
      status: AttemptStatus.FAILED,
      errorMessage: 'provider timeout',
    });

    const response = await request(app.getHttpServer())
      .get(`/api/v1/notifications/${notificationId}/attempts`)
      .expect(200);

    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0]).toMatchObject({
      channel: 'EMAIL',
      provider: 'resend',
      attemptNumber: 1,
      status: 'FAILED',
      errorMessage: 'provider timeout',
    });
  });

  it('retries a failed delivery and rejects a second retry', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload())
      .expect(202);

    const notificationId = created.body.data.id as string;
    const emailDelivery = fakePrisma.deliveries.find(
      (delivery) =>
        delivery.notificationId === notificationId &&
        delivery.channel === NotificationChannel.EMAIL,
    );

    expect(emailDelivery).toBeDefined();
    emailDelivery!.status = NotificationStatus.FAILED;

    const retried = await request(app.getHttpServer())
      .post(`/api/v1/notifications/${notificationId}/retry`)
      .send({ channels: ['EMAIL'] })
      .expect(202);

    expect(retried.body.meta).toEqual({ retriedChannels: ['EMAIL'] });
    expect(retried.body.data.status).toBe('QUEUED');
    expect(
      retried.body.data.deliveries.find(
        (item: { channel: string }) => item.channel === 'EMAIL',
      ).status,
    ).toBe('QUEUED');
    expect(fakeQueue.retried).toHaveLength(1);
    expect(fakeQueue.retried[0].deliveries).toEqual([
      expect.objectContaining({ channel: 'EMAIL' }),
    ]);

    const conflict = await request(app.getHttpServer())
      .post(`/api/v1/notifications/${notificationId}/retry`)
      .send({ channels: ['EMAIL'] })
      .expect(409);

    expect(conflict.body.error.code).toBe('NO_RETRYABLE_DELIVERIES');
  });

  it('returns 404 when retrying a channel that does not exist', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/notifications')
      .send(createPayload({ channels: ['EMAIL'] }))
      .expect(202);

    const response = await request(app.getHttpServer())
      .post(`/api/v1/notifications/${created.body.data.id}/retry`)
      .send({ channels: ['PUSH'] })
      .expect(404);

    expect(response.body.error).toMatchObject({
      code: 'DELIVERY_NOT_FOUND',
      details: { channels: ['PUSH'] },
    });
  });
});
