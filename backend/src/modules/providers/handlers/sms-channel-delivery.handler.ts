import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import type {
  ChannelDeliveryContext,
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../../queue/ports/channel-delivery-handler.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';
import type { SmsProvider } from '../sms/sms-provider.js';
import { SMS_PROVIDER } from '../sms/sms-provider.js';

const E164_PHONE_PATTERN = /^\+[1-9]\d{1,14}$/;

function isValidPhoneNumber(value: string): boolean {
  return E164_PHONE_PATTERN.test(value);
}

/**
 * SMS implementation of the channel delivery port.
 *
 * It translates the worker's channel context into an SMS message and delegates
 * the actual provider call to {@link SmsProvider}. PUSH remains on the existing
 * stub binding.
 */
@Injectable()
export class SmsChannelDeliveryHandler implements ChannelDeliveryHandler {
  readonly provider = 'twilio';

  constructor(
    @Inject(SMS_PROVIDER) private readonly smsProvider: SmsProvider,
    private readonly logger: AppLogger,
  ) {}

  async deliver(
    context: ChannelDeliveryContext,
  ): Promise<ChannelDeliveryResult> {
    if (context.channel !== NotificationChannel.SMS) {
      throw new UnrecoverableError(
        `SMS delivery handler cannot process channel ${context.channel}`,
      );
    }

    const recipient =
      this.optionalString(context.payload.to) ?? context.recipientPhone;

    if (!recipient) {
      throw new UnrecoverableError(
        'Notification recipient does not have a phone number',
      );
    }

    if (!isValidPhoneNumber(recipient)) {
      throw new UnrecoverableError(
        'SMS recipient must be an E.164 phone number',
      );
    }

    const body =
      this.optionalString(context.payload.body) ??
      this.optionalString(context.payload.text) ??
      this.optionalString(context.payload.message) ??
      JSON.stringify(context.payload);

    const result = await this.smsProvider.send({
      from: this.optionalString(context.payload.from),
      to: recipient,
      body,
    });

    this.logger.log({
      event: 'sms.delivery.accepted',
      notificationId: context.notificationId,
      deliveryId: context.deliveryId,
      channel: context.channel,
      attemptNumber: context.attemptNumber,
      jobId: context.jobId,
      provider: result.provider,
      providerMessageId: result.messageId,
      providerStatus: result.status,
    });

    return {
      provider: result.provider,
      providerMessageId: result.messageId,
      status: result.status,
    };
  }

  private optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : undefined;
  }
}
