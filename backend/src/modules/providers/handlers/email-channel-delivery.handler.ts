import { Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import type {
  ChannelDeliveryContext,
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../../queue/ports/channel-delivery-handler.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';
import { Inject } from '@nestjs/common';
import type { EmailProvider } from '../email/email-provider.js';
import { EMAIL_PROVIDER } from '../email/email-provider.js';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * EMAIL implementation of the channel delivery port.
 *
 * It translates the worker's channel context into an email message and delegates
 * the actual provider call to {@link EmailProvider}. It is intentionally not
 * registered as the global handler: SMS and PUSH keep their existing bindings.
 */
@Injectable()
export class EmailChannelDeliveryHandler implements ChannelDeliveryHandler {
  readonly provider = 'resend';

  constructor(
    @Inject(EMAIL_PROVIDER) private readonly emailProvider: EmailProvider,
    private readonly logger: AppLogger,
  ) {}

  async deliver(
    context: ChannelDeliveryContext,
  ): Promise<ChannelDeliveryResult> {
    if (context.channel !== NotificationChannel.EMAIL) {
      throw new UnrecoverableError(
        `Email delivery handler cannot process channel ${context.channel}`,
      );
    }

    const recipient = this.recipient(context);

    if (!recipient) {
      throw new UnrecoverableError(
        'Notification recipient does not have an email address',
      );
    }

    const from = this.optionalString(context.payload.from);

    const subject =
      this.optionalString(context.payload.subject) ?? context.eventType;

    const html =
      this.optionalString(context.payload.html) ??
      this.optionalString(context.payload.body) ??
      `<pre>${escapeHtml(JSON.stringify(context.payload, null, 2))}</pre>`;

    const result = await this.emailProvider.send({
      from,
      to: recipient,
      subject,
      html,
      text: this.optionalString(context.payload.text),
      replyTo: this.optionalString(context.payload.replyTo),
      idempotencyKey: context.idempotencyKey,
    });

    this.logger.log({
      event: 'email.delivery.accepted',
      notificationId: context.notificationId,
      deliveryId: context.deliveryId,
      channel: context.channel,
      attemptNumber: context.attemptNumber,
      jobId: context.jobId,
      provider: result.provider,
      providerMessageId: result.messageId,
    });

    return {
      provider: result.provider,
      providerMessageId: result.messageId,
    };
  }

  private recipient(context: ChannelDeliveryContext): string | undefined {
    const override = this.optionalString(context.payload.to);

    if (override) {
      return override;
    }

    return context.recipientEmail;
  }

  private optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : undefined;
  }

}
