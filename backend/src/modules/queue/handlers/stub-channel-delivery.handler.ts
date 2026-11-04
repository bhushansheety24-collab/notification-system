import { Injectable } from '@nestjs/common';
import { AppLogger } from '../../../common/logger/app.logger.js';
import type {
  ChannelDeliveryContext,
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../ports/channel-delivery-handler.js';

/**
 * Placeholder channel adapter for this phase.
 *
 * It proves the worker lifecycle without pretending that an email/SMS/push
 * provider exists. The real adapters will replace this binding; the queue and
 * status machinery stay unchanged.
 */
@Injectable()
export class StubChannelDeliveryHandler implements ChannelDeliveryHandler {
  readonly provider = 'stub';

  constructor(private readonly logger: AppLogger) {}

  deliver(context: ChannelDeliveryContext): Promise<ChannelDeliveryResult> {
    this.logger.log({
      event: 'channel.delivery.stub',
      notificationId: context.notificationId,
      deliveryId: context.deliveryId,
      channel: context.channel,
      attemptNumber: context.attemptNumber,
      jobId: context.jobId,
    });

    return Promise.resolve({ provider: this.provider });
  }
}
