import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

type AnyFn = (...args: any[]) => any;

/**
 * In-memory stand-in for BullMQ's `Worker`, so no Redis server is needed.
 * It records its constructor arguments and lets the test fire worker events.
 */
class FakeWorker {
  static instances: FakeWorker[] = [];
  /** What `waitUntilReady()` returns; a test can make Redis "hang". */
  static ready: () => Promise<void> = () => Promise.resolve();

  readonly handlers = new Map<string, AnyFn>();
  readonly waitUntilReady = jest.fn<AnyFn>(() => FakeWorker.ready());
  readonly close = jest.fn<AnyFn>().mockResolvedValue(undefined);

  constructor(
    readonly queueName: string,
    readonly processFn: AnyFn,
    readonly options: Record<string, unknown>,
  ) {
    FakeWorker.instances.push(this);
  }

  on(event: string, handler: AnyFn): this {
    this.handlers.set(event, handler);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    this.handlers.get(event)?.(...args);
  }
}

// Keep the rest of BullMQ real (other modules use UnrecoverableError); only
// replace the Worker class, which would otherwise open a Redis connection.
const realBullmq = await import('bullmq');
jest.unstable_mockModule('bullmq', () => ({
  ...realBullmq,
  Worker: FakeWorker,
}));

const { NotificationWorkerService } = await import(
  './notification-worker.service.js'
);

function createHarness(overrides: Record<string, unknown> = {}) {
  const config = {
    notificationQueueName: 'notifications-test',
    redisKeyPrefix: 'notifyx-test',
    notificationWorkerConcurrency: 7,
    redisConnectTimeoutMs: 1_000,
    ...overrides,
  };
  const logger = {
    log: jest.fn<AnyFn>(),
    warn: jest.fn<AnyFn>(),
    error: jest.fn<AnyFn>(),
  };
  const redisConnection = { fake: 'redis-connection' };
  const redisConnections = { create: jest.fn<AnyFn>(() => redisConnection) };
  const processor = { process: jest.fn<AnyFn>().mockResolvedValue(undefined) };

  const service = new NotificationWorkerService(
    config as never,
    logger as never,
    redisConnections as never,
    processor as never,
  );

  return { service, config, logger, redisConnections, redisConnection, processor };
}

describe('NotificationWorkerService', () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    FakeWorker.ready = () => Promise.resolve();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts a BullMQ worker with the configured queue, prefix and concurrency', async () => {
    const harness = createHarness();

    await harness.service.onModuleInit();

    const [worker] = FakeWorker.instances;
    expect(worker.queueName).toBe('notifications-test');
    expect(worker.options).toMatchObject({
      connection: harness.redisConnection,
      prefix: 'notifyx-test',
      concurrency: 7,
    });
    // Workers must block on Redis commands, so retries per request are unlimited.
    expect(harness.redisConnections.create).toHaveBeenCalledWith(
      'notifyx-worker',
      { maxRetriesPerRequest: null },
    );
    expect(harness.logger.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'queue.worker.started' }),
    );
  });

  it('delegates each job to the NotificationJobProcessor', async () => {
    const harness = createHarness();
    await harness.service.onModuleInit();
    const job = { id: 'job-1', data: {} };

    await FakeWorker.instances[0].processFn(job);

    expect(harness.processor.process).toHaveBeenCalledWith(job);
  });

  it('logs failed jobs with their attempt count (retry visibility)', async () => {
    const harness = createHarness();
    await harness.service.onModuleInit();

    FakeWorker.instances[0].emit(
      'failed',
      { id: 'job-1', attemptsMade: 2, data: { notificationId: 'n-1', channel: 'EMAIL' } },
      new Error('provider timeout'),
    );

    expect(harness.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'queue.job.failed',
        jobId: 'job-1',
        attemptsMade: 2,
        error: { name: 'Error', message: 'provider timeout' },
      }),
    );
  });

  it('closes the worker and fails startup when Redis never becomes ready', async () => {
    jest.useFakeTimers();
    FakeWorker.ready = () => new Promise(() => undefined); // never ready
    const harness = createHarness({ redisConnectTimeoutMs: 500 });
    const startup = harness.service.onModuleInit();
    const worker = FakeWorker.instances[0];

    const assertion = expect(startup).rejects.toThrow(
      /Redis is not reachable for the notification worker/,
    );
    await jest.advanceTimersByTimeAsync(500);
    await assertion;

    expect(worker.close).toHaveBeenCalledTimes(1);
    // Shutdown after a failed start has nothing left to close.
    await harness.service.onApplicationShutdown();
    expect(worker.close).toHaveBeenCalledTimes(1);
  });

  it('drains the worker gracefully on shutdown', async () => {
    const harness = createHarness();
    await harness.service.onModuleInit();
    const worker = FakeWorker.instances[0];

    await harness.service.onApplicationShutdown();
    await harness.service.onApplicationShutdown();

    // close() waits for in-flight jobs; a second shutdown is a no-op.
    expect(worker.close).toHaveBeenCalledTimes(1);
  });
});
