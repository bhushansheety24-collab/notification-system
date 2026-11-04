import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { requestIdMiddleware } from './common/middleware/request-id.middleware.js';
import { AppConfigService } from './config/app-config.service.js';

/**
 * Applies cross-cutting HTTP configuration.
 *
 * Extracted from `main.ts` so tests boot exactly the same pipeline as
 * production (prefix, validation, CORS, shutdown hooks).
 */
export function configureApp(app: INestApplication): void {
  const config = app.get(AppConfigService);

  app.setGlobalPrefix(config.apiPrefix);

  // Runs before routing so unmatched routes still get a correlation id.
  app.use(requestIdMiddleware);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: false,
      },
      validationError: {
        target: false,
        value: false,
      },
    }),
  );

  const corsOrigins = config.corsOrigins;

  app.enableCors({
    origin: corsOrigins.includes('*') ? true : corsOrigins,
    credentials: true,
    exposedHeaders: ['x-request-id'],
  });

  app.enableShutdownHooks();

  // Express-specific hardening; ignored on other adapters.
  const instance = app.getHttpAdapter().getInstance() as {
    disable?: (setting: string) => void;
  };
  instance.disable?.('x-powered-by');
}
