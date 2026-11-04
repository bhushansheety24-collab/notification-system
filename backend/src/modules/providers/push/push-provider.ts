/**
 * Provider-independent push notification port.
 */
export interface PushMessage {
  tokens: string[];
  title?: string;
  body?: string;
  data?: Record<string, string>;
}

export type PushDeliveryStatus = 'accepted' | 'delivered' | 'failed';

export interface PushSendResult {
  provider: string;
  messageIds: string[];
  invalidTokens: string[];
  status: PushDeliveryStatus;
}

export interface PushProvider {
  readonly provider: string;
  send(message: PushMessage): Promise<PushSendResult>;
}

/**
 * Injection token for the active push provider.
 */
export const PUSH_PROVIDER = 'PUSH_PROVIDER';
