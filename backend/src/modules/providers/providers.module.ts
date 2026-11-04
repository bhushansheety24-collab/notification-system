import { Module } from '@nestjs/common';
import { AppLogger } from '../../common/logger/app.logger.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { EMAIL_PROVIDER } from './email/email-provider.js';
import { ResendEmailProvider } from './adapters/resend-email.provider.js';
import { SMS_PROVIDER } from './sms/sms-provider.js';
import { TwilioSmsProvider } from './adapters/twilio-sms.provider.js';
import { PUSH_PROVIDER } from './push/push-provider.js';
import { FirebasePushProvider } from './adapters/firebase-push.provider.js';
import {
  FailoverEmailProvider,
  type FailoverProviderOptions,
} from './failover/failover-email.provider.js';
import {
  FailoverSmsProvider,
} from './failover/failover-sms.provider.js';
import {
  FailoverPushProvider,
} from './failover/failover-push.provider.js';

/**
 * ProvidersModule
 *
 * Owns provider adapters. The worker depends on the channel delivery port, not
 * on Resend, Twilio or Firebase directly.
 *
 * Each primary provider is wrapped in a failover provider. A backup provider is
 * intentionally not invented here; operators can register one through the
 * optional backup constructor argument or by replacing the provider token.
 */
@Module({
  providers: [
    ResendEmailProvider,
    TwilioSmsProvider,
    FirebasePushProvider,
    {
      provide: EMAIL_PROVIDER,
      useFactory: (
        primary: ResendEmailProvider,
        logger: AppLogger,
        config: AppConfigService,
      ) => {
        const options: FailoverProviderOptions = {
          failureThreshold: config.providerCircuitFailureThreshold,
          openDurationMs: config.providerCircuitOpenMs,
        };

        return new FailoverEmailProvider(primary, undefined, options, logger);
      },
      inject: [ResendEmailProvider, AppLogger, AppConfigService],
    },
    {
      provide: SMS_PROVIDER,
      useFactory: (
        primary: TwilioSmsProvider,
        logger: AppLogger,
        config: AppConfigService,
      ) => {
        const options: FailoverProviderOptions = {
          failureThreshold: config.providerCircuitFailureThreshold,
          openDurationMs: config.providerCircuitOpenMs,
        };

        return new FailoverSmsProvider(primary, undefined, options, logger);
      },
      inject: [TwilioSmsProvider, AppLogger, AppConfigService],
    },
    {
      provide: PUSH_PROVIDER,
      useFactory: (
        primary: FirebasePushProvider,
        logger: AppLogger,
        config: AppConfigService,
      ) => {
        const options: FailoverProviderOptions = {
          failureThreshold: config.providerCircuitFailureThreshold,
          openDurationMs: config.providerCircuitOpenMs,
        };

        return new FailoverPushProvider(primary, undefined, options, logger);
      },
      inject: [FirebasePushProvider, AppLogger, AppConfigService],
    },
  ],
  exports: [
    EMAIL_PROVIDER,
    ResendEmailProvider,
    SMS_PROVIDER,
    TwilioSmsProvider,
    PUSH_PROVIDER,
    FirebasePushProvider,
  ],
})
export class ProvidersModule {}
