import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CircuitBreaker } from './circuit-breaker.js';

const OPEN_MS = 30_000;

function failTimes(breaker: CircuitBreaker, times: number): void {
  for (let index = 0; index < times; index += 1) {
    breaker.recordFailure();
  }
}

describe('CircuitBreaker', () => {
  let breaker: CircuitBreaker;

  beforeEach(() => {
    // Fake timers also fake Date.now(), so the open -> half-open cooldown can
    // be tested without waiting in real time.
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    breaker = new CircuitBreaker({ failureThreshold: 3, openDurationMs: OPEN_MS });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts closed and lets requests through', () => {
    expect(breaker.currentState).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
    expect(breaker.allowRequest()).toBe(true);
  });

  it('stays closed while failures are below the threshold', () => {
    failTimes(breaker, 2);

    expect(breaker.currentState).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
  });

  it('opens after the threshold of consecutive failures and rejects requests', () => {
    failTimes(breaker, 3);

    expect(breaker.currentState).toBe('open');
    expect(breaker.allowRequest()).toBe(false);
  });

  it('counts only consecutive failures: a success resets the counter', () => {
    failTimes(breaker, 2);
    breaker.recordSuccess();
    failTimes(breaker, 2);

    expect(breaker.currentState).toBe('closed');
  });

  it('stays open until the cooldown has elapsed', () => {
    failTimes(breaker, 3);

    jest.advanceTimersByTime(OPEN_MS - 1);

    expect(breaker.currentState).toBe('open');
    expect(breaker.allowRequest()).toBe(false);
  });

  it('moves to half-open after the cooldown and allows exactly one probe', () => {
    failTimes(breaker, 3);
    jest.advanceTimersByTime(OPEN_MS);

    expect(breaker.currentState).toBe('half-open');
    expect(breaker.allowRequest()).toBe(true);
    // A second concurrent request is rejected while the probe is in flight.
    expect(breaker.allowRequest()).toBe(false);
  });

  it('closes again when the half-open probe succeeds', () => {
    failTimes(breaker, 3);
    jest.advanceTimersByTime(OPEN_MS);
    breaker.allowRequest();

    breaker.recordSuccess();

    expect(breaker.currentState).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
  });

  it('re-opens immediately when the half-open probe fails', () => {
    failTimes(breaker, 3);
    jest.advanceTimersByTime(OPEN_MS);
    breaker.allowRequest();

    // One failure is enough in half-open, even though the threshold is 3.
    breaker.recordFailure();

    expect(breaker.currentState).toBe('open');
    expect(breaker.allowRequest()).toBe(false);

    // ...and the cooldown starts again from the probe failure.
    jest.advanceTimersByTime(OPEN_MS);
    expect(breaker.currentState).toBe('half-open');
  });

  it('reset() returns an open breaker to closed', () => {
    failTimes(breaker, 3);

    breaker.reset();

    expect(breaker.currentState).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
  });
});
