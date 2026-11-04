export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  failureThreshold: number;
  openDurationMs: number;
}

/**
 * Small in-memory circuit breaker.
 *
 * State is per process. That is sufficient for provider failover in a single
 * worker/API process; a multi-instance deployment can replace this with a
 * Redis-backed implementation without changing the failover providers.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenInFlight = false;

  constructor(private readonly options: CircuitBreakerOptions) {}

  get currentState(): CircuitState {
    if (
      this.state === 'open' &&
      Date.now() - this.openedAt >= this.options.openDurationMs
    ) {
      this.state = 'half-open';
      this.halfOpenInFlight = false;
    }

    return this.state;
  }

  allowRequest(): boolean {
    const state = this.currentState;

    if (state === 'closed') {
      return true;
    }

    if (state === 'half-open') {
      if (this.halfOpenInFlight) {
        return false;
      }

      this.halfOpenInFlight = true;
      return true;
    }

    return false;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = false;
    this.state = 'closed';
  }

  recordFailure(): void {
    this.halfOpenInFlight = false;

    if (this.state === 'half-open') {
      this.state = 'open';
      this.openedAt = Date.now();
      return;
    }

    this.consecutiveFailures += 1;

    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.state = 'open';
      this.openedAt = Date.now();
    }
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = false;
    this.state = 'closed';
    this.openedAt = 0;
  }
}
