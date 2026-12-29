/**
 * In-memory circuit breaker, one instance per provider per gateway replica (ADR-013).
 * closed -> open after `failureThreshold` counted failures within `windowMs`; after `cooldownMs`
 * the next `tryAcquire()` moves it to half-open and is the single probe (every other caller is
 * denied until the probe reports). Probe success closes it, probe failure re-opens it with a
 * fresh cooldown, and a probe that ends in a non-counting outcome just frees the slot.
 *
 * Usage: `const permit = breaker.tryAcquire(); if (!permit) skip; ...; breaker.record(permit, r);`.
 * Permits make stale results harmless: a result from a call admitted in an earlier state cannot
 * release or close the half-open probe (only failures while closed still count). Clock is injectable.
 */
import type { ChatResult, UpstreamError } from './types.ts';

export type BreakerState = 'closed' | 'open' | 'half_open';
export type BreakerOutcome = 'success' | 'failure' | 'ignored';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  windowMs?: number;
  cooldownMs?: number;
  now?: () => number;
  onStateChange?: (from: BreakerState, to: BreakerState) => void;
}

export interface BreakerSnapshot {
  state: BreakerState;
  recentFailures: number;
  probeInFlight: boolean;
  /** Ms until a probe is allowed; 0 unless open. */
  retryInMs: number;
}

/** Failures that say "the provider is unhealthy": network, timeout, 429 and 5xx (incl. 529). */
export function countsAsBreakerFailure(error: UpstreamError): boolean {
  if (error.kind === 'network' || error.kind === 'timeout') return true;
  return (
    error.kind === 'http' &&
    error.status !== undefined &&
    (error.status === 429 || error.status >= 500)
  );
}

export function outcomeOf(result: ChatResult): BreakerOutcome {
  if (result.ok) return 'success';
  return countsAsBreakerFailure(result.error) ? 'failure' : 'ignored';
}

/** Proof that `tryAcquire()` admitted a call. Only the half-open probe's permit can move half-open state. */
export interface BreakerPermit {
  readonly probe: boolean;
}

export class CircuitBreaker {
  readonly #threshold: number;
  readonly #windowMs: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  readonly #onStateChange: ((from: BreakerState, to: BreakerState) => void) | undefined;
  #state: BreakerState = 'closed';
  #failures: number[] = [];
  #openedAt = 0;
  #probe: BreakerPermit | null = null;

  constructor(options: CircuitBreakerOptions = {}) {
    this.#threshold = options.failureThreshold ?? 5;
    this.#windowMs = options.windowMs ?? 30_000;
    this.#cooldownMs = options.cooldownMs ?? 15_000;
    this.#now = options.now ?? Date.now;
    this.#onStateChange = options.onStateChange;
  }

  /** A permit if a call may go ahead, else null. In half-open exactly one caller gets the probe permit. */
  tryAcquire(): BreakerPermit | null {
    if (this.#state === 'closed') return { probe: false };
    if (this.#state === 'open') {
      if (this.#now() - this.#openedAt < this.#cooldownMs) return null;
      this.#transition('half_open');
    }
    if (this.#probe) return null;
    this.#probe = { probe: true };
    return this.#probe;
  }

  /**
   * Reports the outcome of a call admitted with `permit`. Half-open state changes only come from
   * the live probe permit. Otherwise only failures while closed count; everything else is stale.
   */
  report(permit: BreakerPermit, outcome: BreakerOutcome): void {
    if (permit.probe) {
      if (this.#state !== 'half_open' || this.#probe !== permit) return;
      this.#probe = null;
      if (outcome === 'success') {
        this.#failures = [];
        this.#transition('closed');
      } else if (outcome === 'failure') {
        this.#open();
      }
      return;
    }
    if (this.#state === 'closed' && outcome === 'failure') {
      const now = this.#now();
      this.#failures = this.#failures.filter((t) => now - t < this.#windowMs);
      this.#failures.push(now);
      if (this.#failures.length >= this.#threshold) this.#open();
    }
  }

  /** Convenience: classify an attempt result and report it. */
  record(permit: BreakerPermit, result: ChatResult): void {
    this.report(permit, outcomeOf(result));
  }
  snapshot(): BreakerSnapshot {
    const now = this.#now();
    return {
      state: this.#state,
      recentFailures: this.#failures.filter((t) => now - t < this.#windowMs).length,
      probeInFlight: this.#probe !== null,
      retryInMs:
        this.#state === 'open' ? Math.max(0, this.#cooldownMs - (now - this.#openedAt)) : 0,
    };
  }

  #open(): void {
    this.#openedAt = this.#now();
    this.#failures = [];
    this.#transition('open');
  }

  #transition(to: BreakerState): void {
    const from = this.#state;
    if (from === to) return;
    this.#state = to;
    if (to !== 'half_open') this.#probe = null;
    this.#onStateChange?.(from, to);
  }
}
