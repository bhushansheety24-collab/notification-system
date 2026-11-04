import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { AppLogger } from './common/logger/app.logger.js';
import { AppConfigService } from './config/app-config.service.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });

  // Flush buffered bootstrap logs through the structured logger.
  const logger = app.get(AppLogger);
  app.useLogger(logger);

  configureApp(app);
  app.enableShutdownHooks();

  const config = app.get(AppConfigService);

  await app.listen(config.port);

  logger.log({
    event: 'application.started',
    service: config.appName,
    version: config.version,
    environment: config.environment,
    port: config.port,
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
      event: 'application.bootstrap.failed',
      error: payload,
    })}\n`,
  );

  process.exit(1);
});
