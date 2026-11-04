import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { RequestContextInterceptor } from './common/interceptors/request-context.interceptor.js';
import { LoggerModule } from './common/logger/logger.module.js';
import { AppConfigModule } from './config/app-config.module.js';
import { PrismaModule } from './infrastructure/prisma/prisma.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { ProvidersModule } from './modules/providers/providers.module.js';
import { QueueModule } from './modules/queue/queue.module.js';
import { TemplatesModule } from './modules/templates/templates.module.js';
import { UsersModule } from './modules/users/users.module.js';

@Module({
  imports: [
    // Platform
    AppConfigModule,
    LoggerModule,
    PrismaModule,

    // Feature modules
    HealthModule,
    NotificationsModule,
    UsersModule,
    TemplatesModule,
    ProvidersModule,
    QueueModule,
  ],
  providers: [
    // Registered as providers (not `useGlobal*`) so Nest can inject their
    // dependencies — the logger and the HTTP adapter host.
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestContextInterceptor,
    },
  ],
})
export class AppModule {}
