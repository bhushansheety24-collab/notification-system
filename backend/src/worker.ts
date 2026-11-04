import { NestFactory } from '@nestjs/core';
import { AppLogger } from './common/logger/app.logger.js';
import { AppConfigService } from './config/app-config.service.js';
import { NotificationWorkerModule } from './modules/queue/notification-worker.module.js';

/**
 * Worker process entrypoint.
 *
 * No HTTP adapter is created. Nest's shutdown hooks let BullMQ drain active
 * jobs on SIGINT/SIGTERM before the process exits.
 */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(
    NotificationWorkerModule,
    { bufferLogs: true },
  );

  const logger = app.get(AppLogger);
  app.useLogger(logger);
  app.enableShutdownHooks();

  const config = app.get(AppConfigService);

  logger.log({
    event: 'worker.started',
    service: config.appName,
    version: config.version,
    environment: config.environment,
    queue: config.notificationQueueName,
    concurrency: config.notificationWorkerConcurrency,
    pid: process.pid,
  });
}

await bootstrap().catch((error: unknown) => {
  const payload =
    error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : { message: String(error) };

  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'fatal',
      service: 'notifyx-worker',
      event: 'worker.bootstrap.failed',
      ...payload,
    })}\n`,
  );

  process.exitCode = 1;
});
