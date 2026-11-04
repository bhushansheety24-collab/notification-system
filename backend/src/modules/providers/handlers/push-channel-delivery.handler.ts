import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { FirebasePushError } from '../../../common/errors/firebase-push.error.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import type {
  ChannelDeliveryContext,
  ChannelDeliveryHandler,
  ChannelDeliveryResult,
} from '../../queue/ports/channel-delivery-handler.js';
import { NotificationChannel } from '../../notifications/notifications.enums.js';
import type { PushProvider } from '../push/push-provider.js';
import { PUSH_PROVIDER } from '../push/push-provider.js';

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const result: Record<string, string> = {};

  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    } else if (entry !== null && entry !== undefined) {
      result[key] = String(entry);
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * PUSH implementation of the channel delivery port.
 *
 * Firebase acceptance is not delivery. Invalid or expired tokens are removed
 * from PostgreSQL so later jobs do not repeatedly fail on them.
 */
@Injectable()
export class PushChannelDeliveryHandler implements ChannelDeliveryHandler {
  readonly provider = 'firebase';

  constructor(
    @Inject(PUSH_PROVIDER) private readonly pushProvider: PushProvider,
    private readonly prisma: PrismaService,
    private readonly logger: AppLogger,
  ) {}

  async deliver(
    context: ChannelDeliveryContext,
  ): Promise<ChannelDeliveryResult> {
    if (context.channel !== NotificationChannel.PUSH) {
      throw new UnrecoverableError(
        `Push delivery handler cannot process channel ${context.channel}`,
      );
    }

    const tokens = this.tokens(context);

    if (tokens.length === 0) {
      throw new UnrecoverableError(
        'Notification recipient has no registered push device tokens',
      );
    }

    let result: Awaited<ReturnType<PushProvider['send']>>;

    try {
      result = await this.pushProvider.send({
        tokens,
        title: optionalString(context.payload.title),
        body:
          optionalString(context.payload.body) ??
          optionalString(context.payload.message),
        data: toStringRecord(context.payload.data),
      });
    } catch (error) {
      if (error instanceof FirebasePushError && error.invalidTokens.length > 0) {
        await this.prisma.deviceToken.deleteMany({
          where: { token: { in: error.invalidTokens } },
        });

        this.logger.warn({
          event: 'push.delivery.invalid-tokens-removed',
          notificationId: context.notificationId,
          deliveryId: context.deliveryId,
          channel: context.channel,
          attemptNumber: context.attemptNumber,
          jobId: context.jobId,
          invalidTokenCount: error.invalidTokens.length,
        });
      }

      throw error;
    }

    if (result.invalidTokens.length > 0) {
      await this.prisma.deviceToken.deleteMany({
        where: { token: { in: result.invalidTokens } },
      });

      this.logger.warn({
        event: 'push.delivery.invalid-tokens-removed',
        notificationId: context.notificationId,
        deliveryId: context.deliveryId,
        channel: context.channel,
        attemptNumber: context.attemptNumber,
        jobId: context.jobId,
        invalidTokenCount: result.invalidTokens.length,
      });
    }

    if (result.messageIds.length === 0) {
      throw new UnrecoverableError(
        'Firebase did not accept any push notification',
      );
    }

    this.logger.log({
      event: 'push.delivery.accepted',
      notificationId: context.notificationId,
      deliveryId: context.deliveryId,
      channel: context.channel,
      attemptNumber: context.attemptNumber,
      jobId: context.jobId,
      provider: result.provider,
      providerMessageId: result.messageIds[0],
      acceptedCount: result.messageIds.length,
    });

    return {
      provider: result.provider,
      providerMessageId: result.messageIds[0],
      status: result.status,
    };
  }

  private tokens(context: ChannelDeliveryContext): string[] {
    const override = context.payload.tokens;

    if (Array.isArray(override)) {
      return override.filter(
        (token): token is string =>
          typeof token === 'string' && token.trim().length > 0,
      );
    }

    return context.recipientDeviceTokens ?? [];
  }
}
