import { Injectable } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  getApp,
  getApps,
  initializeApp,
  cert,
} from 'firebase-admin/app';
import { getMessaging, type BatchResponse, type Messaging } from 'firebase-admin/messaging';
import { AppLogger } from '../../../common/logger/app.logger.js';
import { FirebasePushError } from '../../../common/errors/firebase-push.error.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  PushMessage,
  PushProvider,
  PushSendResult,
} from '../push/push-provider.js';

interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

function normalizePrivateKey(value: string): string {
  return value.replace(/\\n/g, '\n');
}

/**
 * Firebase Cloud Messaging implementation of {@link PushProvider}.
 *
 * FCM "acceptance" is not delivery. This adapter returns the message IDs
 * handed off to FCM; final delivery status requires FCM delivery receipts.
 */
@Injectable()
export class FirebasePushProvider implements PushProvider {
  readonly provider = 'firebase';

  private messaging?: Messaging;
  private serviceAccount?: FirebaseServiceAccount;

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLogger,
  ) {}

  private getServiceAccount(): FirebaseServiceAccount {
    if (this.serviceAccount) {
      return this.serviceAccount;
    }

    try {
      const raw = readFileSync(
        resolve(process.cwd(), this.config.firebaseServiceAccountPath),
        'utf8',
      );
      const parsed = JSON.parse(raw) as Partial<FirebaseServiceAccount>;

      if (
        !parsed.project_id ||
        !parsed.client_email ||
        !parsed.private_key
      ) {
        throw new Error('Firebase service account JSON is incomplete');
      }

      this.serviceAccount = {
        project_id: parsed.project_id,
        client_email: parsed.client_email,
        private_key: normalizePrivateKey(parsed.private_key),
      };

      return this.serviceAccount;
    } catch (fileError) {
      if (
        this.config.firebaseProjectId &&
        this.config.firebaseClientEmail &&
        this.config.firebasePrivateKey
      ) {
        this.serviceAccount = {
          project_id: this.config.firebaseProjectId,
          client_email: this.config.firebaseClientEmail,
          private_key: normalizePrivateKey(this.config.firebasePrivateKey),
        };

        return this.serviceAccount;
      }

      throw new FirebasePushError(
        'Firebase service account is not configured',
        false,
        undefined,
        undefined,
        [],
        fileError,
      );
    }
  }

  private getMessaging(): Messaging {
    if (this.messaging) {
      return this.messaging;
    }

    const serviceAccount = this.getServiceAccount();
    const app =
      getApps().length > 0
        ? getApp()
        : initializeApp({
            credential: cert({
              projectId: serviceAccount.project_id,
              clientEmail: serviceAccount.client_email,
              privateKey: serviceAccount.private_key,
            }),
          });

    this.messaging = getMessaging(app);
    return this.messaging;
  }

  async send(message: PushMessage): Promise<PushSendResult> {
    this.getServiceAccount();

    if (message.tokens.length === 0) {
      throw new FirebasePushError('No push device tokens were provided', false);
    }

    let response: BatchResponse;

    try {
      response = await this.getMessaging().sendEachForMulticast({
        tokens: message.tokens,
        notification:
          message.title || message.body
            ? {
                title: message.title,
                body: message.body,
              }
            : undefined,
        data: message.data,
      });
    } catch (error) {
      this.logger.warn({
        event: 'push.provider.network-error',
        provider: this.provider,
        error: this.describeError(error),
      });

      throw new FirebasePushError(
        'Firebase push request failed before a response was received',
        true,
        undefined,
        undefined,
        [],
        error,
      );
    }

    const messageIds: string[] = [];
    const invalidTokens: string[] = [];
    const errors: Array<{ code?: string; message: string }> = [];

    response.responses.forEach((result, index) => {
      if (result.success && result.messageId) {
        messageIds.push(result.messageId);
      } else if (result.error) {
        const code = result.error.code;

        if (code && INVALID_TOKEN_CODES.has(code)) {
          invalidTokens.push(message.tokens[index]);
        }

        errors.push({
          code,
          message: result.error.message,
        });
      }
    });

    if (messageIds.length > 0) {
      this.logger.log({
        event: 'push.provider.accepted',
        provider: this.provider,
        acceptedCount: messageIds.length,
        failureCount: response.failureCount,
      });

      return {
        provider: this.provider,
        messageIds,
        invalidTokens,
        status: 'accepted',
      };
    }

    const firstError = errors[0];
    const allInvalid =
      errors.length > 0 &&
      errors.every((error) => error.code && INVALID_TOKEN_CODES.has(error.code));

    if (allInvalid) {
      this.logger.warn({
        event: 'push.provider.invalid-tokens',
        provider: this.provider,
        invalidTokenCount: invalidTokens.length,
      });

      return {
        provider: this.provider,
        messageIds: [],
        invalidTokens,
        status: 'failed',
      };
    }

    // A batch can contain both expired tokens and a transient provider error.
    // Classify the whole batch as retryable when any non-invalid error is
    // retryable, so a later attempt can still deliver to the valid tokens.
    const retryableError = errors.find(
      (error) =>
        error.code !== undefined &&
        !INVALID_TOKEN_CODES.has(error.code) &&
        this.isRetryable(error.code),
    );
    const retryable =
      retryableError !== undefined ||
      errors.some(
        (error) =>
          error.code === undefined || !INVALID_TOKEN_CODES.has(error.code ?? ''),
      );

    throw new FirebasePushError(
      `Firebase push failed: ${firstError?.message ?? 'unknown error'}`,
      retryable,
      undefined,
      firstError?.code,
      invalidTokens,
    );
  }

  private isRetryable(code?: string): boolean {
    if (!code) {
      return true;
    }

    return (
      code === 'messaging/server-unavailable' ||
      code === 'messaging/internal-error' ||
      code === 'messaging/quota-exceeded'
    );
  }

  private describeError(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
      return { name: error.name, message: error.message };
    }

    return { name: 'Error', message: String(error) };
  }
}
