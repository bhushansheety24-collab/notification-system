import type { NotificationChannel } from '../../notifications/notifications.enums.js';

/**
 * Provider-independent email port.
 *
 * The worker and delivery handlers depend on this interface, never on the
 * Resend SDK or its HTTP API. A different email provider can replace
 * `ResendEmailAdapter` without touching queue, retry or status code.
 */
export interface EmailMessage {
  from?: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  /**
   * Optional provider-side idempotency key. Used by providers that expose
   * request de-duplication (Resend sends it as `Idempotency-Key`).
   */
  idempotencyKey?: string;
}

export interface EmailSendResult {
  provider: string;
  messageId: string;
}

export interface EmailProvider {
  readonly provider: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

/**
 * Injection token for the active email provider.
 */
export const EMAIL_PROVIDER = 'EMAIL_PROVIDER';

// Re-exported for convenience; keeps the provider module's public surface small.
export type { NotificationChannel };
