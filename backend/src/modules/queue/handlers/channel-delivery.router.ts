import { Injectable } from '@nestjs/common';
import type {
  ChannelDeliveryContext,
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../ports/channel-delivery-handler.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';
import { EmailChannelDeliveryHandler } from '../../providers/handlers/email-channel-delivery.handler.js';
import { PushChannelDeliveryHandler } from '../../providers/handlers/push-channel-delivery.handler.js';
import { SmsChannelDeliveryHandler } from '../../providers/handlers/sms-channel-delivery.handler.js';
import { StubChannelDeliveryHandler } from './stub-channel-delivery.handler.js';

/**
 * Routes a delivery to the adapter that owns its channel.
 *
 * Email uses Resend. SMS and PUSH keep the existing stub binding until their
 * adapters are implemented, so this change cannot break those channels.
 */
@Injectable()
export class ChannelDeliveryRouter implements ChannelDeliveryHandler {
  readonly provider = 'multi-channel';

  constructor(
    private readonly email: EmailChannelDeliveryHandler,
    private readonly sms: SmsChannelDeliveryHandler,
    private readonly push: PushChannelDeliveryHandler,
    private readonly fallback: StubChannelDeliveryHandler,
  ) {}

  providerFor(channel: NotificationChannel): string {
    if (channel === NotificationChannel.EMAIL) {
      return this.email.provider;
    }

    if (channel === NotificationChannel.SMS) {
      return this.sms.provider;
    }

    if (channel === NotificationChannel.PUSH) {
      return this.push.provider;
    }

    return this.fallback.provider;
  }

  async deliver(
    context: ChannelDeliveryContext,
  ): Promise<ChannelDeliveryResult> {
    if (context.channel === NotificationChannel.EMAIL) {
      return this.email.deliver(context);
    }

    if (context.channel === NotificationChannel.SMS) {
      return this.sms.deliver(context);
    }

    if (context.channel === NotificationChannel.PUSH) {
      return this.push.deliver(context);
    }

    return this.fallback.deliver(context);
  }
}
