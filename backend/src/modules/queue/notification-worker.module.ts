import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../config/app-config.module.js';
import { LoggerModule } from '../../common/logger/logger.module.js';
import { PrismaModule } from '../../infrastructure/prisma/prisma.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { EmailChannelDeliveryHandler } from '../providers/handlers/email-channel-delivery.handler.js';
import { PushChannelDeliveryHandler } from '../providers/handlers/push-channel-delivery.handler.js';
import { SmsChannelDeliveryHandler } from '../providers/handlers/sms-channel-delivery.handler.js';
import { ChannelDeliveryRouter } from './handlers/channel-delivery.router.js';
import { StubChannelDeliveryHandler } from './handlers/stub-channel-delivery.handler.js';
import { CHANNEL_DELIVERY_HANDLER } from './queue.constants.js';
import { QueueModule } from './queue.module.js';
import { NotificationJobProcessor } from './workers/notification-job.processor.js';
import { NotificationWorkerService } from './workers/notification-worker.service.js';

/**
 * Worker application module.
 *
 * Deliberately separate from `AppModule`: the API can scale horizontally
 * without consuming jobs, and the worker can scale on queue depth without
 * opening an HTTP port.
 */
@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    PrismaModule,
    QueueModule,
    ProvidersModule,
  ],
  providers: [
    NotificationJobProcessor,
    NotificationWorkerService,
    StubChannelDeliveryHandler,
    EmailChannelDeliveryHandler,
    SmsChannelDeliveryHandler,
    PushChannelDeliveryHandler,
    ChannelDeliveryRouter,
    {
      provide: CHANNEL_DELIVERY_HANDLER,
      useExisting: ChannelDeliveryRouter,
    },
  ],
})
export class NotificationWorkerModule {}
