/**
 * Provider-independent SMS port.
 *
 * The worker and delivery handlers depend on this interface, never on the
 * Twilio SDK. A different SMS provider can replace `TwilioSmsProvider`
 * without touching queue, retry or status code.
 */
export interface SmsMessage {
  from?: string;
  to: string;
  body: string;
}

export type SmsDeliveryStatus =
  | 'accepted'
  | 'sent'
  | 'delivered'
  | 'failed';

export interface SmsSendResult {
  provider: string;
  messageId: string;
  status: SmsDeliveryStatus;
}

export interface SmsProvider {
  readonly provider: string;
  send(message: SmsMessage): Promise<SmsSendResult>;
}

/**
 * Injection token for the active SMS provider.
 */
export const SMS_PROVIDER = 'SMS_PROVIDER';
