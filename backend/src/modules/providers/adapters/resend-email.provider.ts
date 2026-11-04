import { Injectable } from '@nestjs/common';
import { Resend } from 'resend';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { EmailProviderError } from '../../../common/errors/email-provider.error.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  EmailMessage,
  EmailProvider,
  EmailSendResult,
} from '../email/email-provider.js';

interface ResendErrorLike {
  message?: string;
  statusCode?: number;
  name?: string;
}

/**
 * Resend implementation of {@link EmailProvider} using the official Resend
 * Node.js SDK.
 *
 * The adapter is the only Resend-aware code in the application. Queue, retry
 * and status machinery depend on {@link EmailProvider} only.
 */
@Injectable()
export class ResendEmailProvider implements EmailProvider {
  readonly provider = 'resend';

  private readonly client: Resend;

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
  ) {
    this.client = new Resend(this.config.resendApiKey);
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (!this.config.resendApiKey) {
      throw new EmailProviderError('RESEND_API_KEY is not configured', false);
    }

    const from =
      message.from || this.config.emailFrom || this.config.resendFromEmail;

    if (!from) {
      throw new EmailProviderError(
        'EMAIL_FROM is not configured',
        false,
      );
    }

    let data: { id: string } | null = null;
    let error: ResendErrorLike | null = null;

    try {
      const payload = {
        from,
        to: message.to,
        subject: message.subject,
        ...(message.html ? { html: message.html } : {}),
        ...(message.text ? { text: message.text } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      } as never;

      const result = message.idempotencyKey
        ? await this.client.emails.send(payload, {
            idempotencyKey: message.idempotencyKey,
          })
        : await this.client.emails.send(payload);

      data = result.data as { id: string } | null;
      error = result.error as ResendErrorLike | null;
    } catch (caught) {
      this.logger.warn({
        event: 'email.provider.network-error',
        provider: this.provider,
        error: this.describeError(caught),
      });

      throw new EmailProviderError(
        'Resend request failed before a response was received',
        true,
        undefined,
        caught,
      );
    }

    if (error) {
      const statusCode = error.statusCode;
      const retryable =
        statusCode === 429 ||
        (typeof statusCode === 'number' && statusCode >= 500) ||
        statusCode === undefined;

      this.logger.warn({
        event: 'email.provider.rejected',
        provider: this.provider,
        statusCode: statusCode ?? null,
        retryable,
        error: error.message ?? error.name ?? 'request failed',
      });

      throw new EmailProviderError(
        `Resend API request failed: ${
          error.message ?? error.name ?? 'request failed'
        }`,
        retryable,
        statusCode,
      );
    }

    const messageId = data?.id;

    if (!messageId) {
      throw new EmailProviderError(
        'Resend response did not include an email id',
        false,
      );
    }

    this.logger.log({
      event: 'email.provider.accepted',
      provider: this.provider,
      providerMessageId: messageId,
    });

    return {
      provider: this.provider,
      messageId,
    };
  }

  private describeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }

    return { name: 'Error', message: String(error) };
  }
}
