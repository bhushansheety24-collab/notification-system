import { Injectable } from '@nestjs/common';
import twilio from 'twilio';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { SmsProviderError } from '../../../common/errors/sms-provider.error.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  SmsMessage,
  SmsProvider,
  SmsSendResult,
  SmsDeliveryStatus,
} from '../sms/sms-provider.js';

interface TwilioErrorLike {
  message?: string;
  status?: number;
  code?: number;
}

interface TwilioMessageResult {
  sid: string;
  status: string;
}

const E164_PHONE_PATTERN = /^\+[1-9]\d{1,14}$/;

function isValidPhoneNumber(value: string): boolean {
  return E164_PHONE_PATTERN.test(value);
}

function mapTwilioStatus(status: string): SmsDeliveryStatus {
  switch (status) {
    case 'delivered':
      return 'delivered';
    case 'failed':
    case 'undelivered':
    case 'canceled':
      return 'failed';
    case 'accepted':
    case 'queued':
    case 'sending':
      return 'accepted';
    case 'sent':
    case 'receiving':
    case 'received':
    case 'read':
    case 'partially_delivered':
      return 'sent';
    default:
      return 'accepted';
  }
}

/**
 * Twilio implementation of {@link SmsProvider}.
 *
 * The adapter is the only Twilio-aware code in the application. Queue, retry
 * and status machinery depend on {@link SmsProvider} only.
 */
@Injectable()
export class TwilioSmsProvider implements SmsProvider {
  readonly provider = 'twilio';

  private readonly client: ReturnType<typeof twilio>;

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
  ) {
    this.client = twilio(
      this.config.twilioAccountSid,
      this.config.twilioAuthToken,
    );
  }

  async send(message: SmsMessage): Promise<SmsSendResult> {
    if (!this.config.twilioAccountSid) {
      throw new SmsProviderError('TWILIO_ACCOUNT_SID is not configured', false);
    }

    if (!this.config.twilioAuthToken) {
      throw new SmsProviderError('TWILIO_AUTH_TOKEN is not configured', false);
    }

    const from =
      message.from ||
      this.config.twilioPhoneNumber ||
      this.config.twilioFromNumber;

    if (!from) {
      throw new SmsProviderError('TWILIO_FROM_NUMBER is not configured', false);
    }

    if (!isValidPhoneNumber(message.to)) {
      throw new SmsProviderError(
        'SMS recipient must be an E.164 phone number',
        false,
      );
    }

    let result: TwilioMessageResult;

    try {
      result = (await this.client.messages.create({
        to: message.to,
        from,
        body: message.body,
      })) as unknown as TwilioMessageResult;
    } catch (error) {
      const twilioError = error as TwilioErrorLike;
      const statusCode = twilioError.status;
      const retryable =
        statusCode === 429 ||
        twilioError.code === 20429 ||
        (typeof statusCode === 'number' && statusCode >= 500) ||
        statusCode === undefined;

      this.logger.warn({
        event: 'sms.provider.rejected',
        provider: this.provider,
        statusCode: statusCode ?? null,
        providerCode: twilioError.code ?? null,
        retryable,
        error: twilioError.message ?? String(error),
      });

      throw new SmsProviderError(
        `Twilio API request failed: ${
          twilioError.message ?? String(error)
        }`,
        retryable,
        statusCode,
        twilioError.code,
        error,
      );
    }

    const status = mapTwilioStatus(result.status);

    if (status === 'failed') {
      throw new SmsProviderError(
        `Twilio message ${result.sid} failed with status ${result.status}`,
        false,
        undefined,
        undefined,
      );
    }

    this.logger.log({
      event: 'sms.provider.accepted',
      provider: this.provider,
      providerMessageId: result.sid,
      providerStatus: result.status,
    });

    return {
      provider: this.provider,
      messageId: result.sid,
      status,
    };
  }
}
