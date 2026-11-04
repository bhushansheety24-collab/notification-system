import { AppLogger } from '../../../common/logger/app.logger.js';
import { isPermanentDeliveryFailure } from '../../../common/errors/delivery-error-classifier.js';
import type { EmailMessage, EmailProvider, EmailSendResult } from '../email/email-provider.js';
import { CircuitBreaker } from './circuit-breaker.js';

function hasStatusCode(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const record = error as { statusCode?: unknown; status?: unknown };

  return (
    (typeof record.statusCode === 'number' &&
      Number.isInteger(record.statusCode)) ||
    (typeof record.status === 'number' && Number.isInteger(record.status))
  );
}

function attachProvider(error: unknown, provider: string): Error {
  if (error instanceof Error) {
    (error as { provider?: string }).provider = provider;
    return error;
  }

  const wrapped = new Error(String(error));
  (wrapped as { provider?: string }).provider = provider;
  return wrapped;
}

export interface FailoverProviderOptions {
  failureThreshold: number;
  openDurationMs: number;
}

/**
 * Failover wrapper for email providers.
 *
 * A backup is used only when the primary fails with a retryable error that
 * includes an HTTP status code. Network timeouts and other failures without a
 * response are not failed over, because the primary may already have accepted
 * the message; retrying the primary with the same idempotency key is safer.
 */
export class FailoverEmailProvider implements EmailProvider {
  readonly provider: string;

  private readonly primaryBreaker: CircuitBreaker;
  private readonly backupBreaker?: CircuitBreaker;

  constructor(
    private readonly primary: EmailProvider,
    private readonly backup: EmailProvider | undefined,
    options: FailoverProviderOptions,
    private readonly logger: AppLogger,
  ) {
    this.provider = primary.provider;
    this.primaryBreaker = new CircuitBreaker(options);
    this.backupBreaker = backup
      ? new CircuitBreaker(options)
      : undefined;
  }

  get primaryProvider(): EmailProvider {
    return this.primary;
  }

  get backupProvider(): EmailProvider | undefined {
    return this.backup;
  }

  get primaryCircuitState(): string {
    return this.primaryBreaker.currentState;
  }

  get backupCircuitState(): string | undefined {
    return this.backupBreaker?.currentState;
  }

  resetCircuits(): void {
    this.primaryBreaker.reset();
    this.backupBreaker?.reset();
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.primaryBreaker.allowRequest()) {
      try {
        const result = await this.primary.send(message);
        this.primaryBreaker.recordSuccess();
        return result;
      } catch (error) {
        this.primaryBreaker.recordFailure();

        const permanent = isPermanentDeliveryFailure(error);
        const failoverEligible =
          !permanent && hasStatusCode(error) && this.backup !== undefined;

        if (!failoverEligible || !this.backupBreaker?.allowRequest()) {
          throw attachProvider(error, this.primary.provider);
        }

        this.logger.warn({
          event: 'provider.failover.attempt',
          primary: this.primary.provider,
          backup: this.backup?.provider,
          error:
            error instanceof Error
              ? { name: error.name, message: error.message }
              : { message: String(error) },
        });

        try {
          const result = await this.backup!.send(message);
          this.backupBreaker.recordSuccess();
          return result;
        } catch (backupError) {
          this.backupBreaker.recordFailure();
          throw attachProvider(backupError, this.backup!.provider);
        }
      }
    }

    if (this.backup && this.backupBreaker?.allowRequest()) {
      try {
        const result = await this.backup.send(message);
        this.backupBreaker.recordSuccess();
        return result;
      } catch (backupError) {
        this.backupBreaker.recordFailure();
        throw attachProvider(backupError, this.backup.provider);
      }
    }

    throw attachProvider(
      new Error('All configured email providers are unavailable'),
      this.primary.provider,
    );
  }
}
