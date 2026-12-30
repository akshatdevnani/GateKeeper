/**
 * The candidate loop shared by chat and embeddings (ADR-030). Given an ordered candidate list it
 * tries each in turn: skip a provider whose circuit breaker denies a permit, otherwise call it
 * with retries (backoff + full jitter, inside one overall deadline) and move on to the next
 * candidate when the failure is one another provider could plausibly fix. Breakers are
 * in-memory, one per provider per replica (ADR-013).
 *
 * What counts as one *attempt* is decided by the caller's `attempt` function: for a stream it
 * includes reading up to the first client-visible event, so a provider that fails before the
 * first byte is retried and failed over; nothing is ever written to the client before that.
 * This module knows nothing about HTTP responses, SSE or OpenAI bodies.
 */
import { CircuitBreaker, outcomeOf, UpstreamError, withRetries } from '@gatekeeper/providers';
import type {
  BreakerOutcome,
  BreakerSnapshot,
  BreakerState,
  RetryPolicy,
  UpstreamResponse,
} from '@gatekeeper/providers';
import type { LatencyTracker } from '../latency.ts';

export interface BreakerSettings {
  failureThreshold: number;
  windowMs: number;
  cooldownMs: number;
}

export interface BreakerLog {
  warn(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

/** Lazily creates one breaker per provider id and logs its state transitions. */
export class BreakerRegistry {
  readonly #settings: BreakerSettings;
  readonly #log: BreakerLog;
  readonly #now: (() => number) | undefined;
  readonly #breakers = new Map<string, CircuitBreaker>();

  constructor(settings: BreakerSettings, log: BreakerLog, now?: () => number) {
    this.#settings = settings;
    this.#log = log;
    this.#now = now;
  }

  for(providerId: string): CircuitBreaker {
    let breaker = this.#breakers.get(providerId);
    if (!breaker) {
      breaker = new CircuitBreaker({
        ...this.#settings,
        ...(this.#now && { now: this.#now }),
        onStateChange: (from: BreakerState, to: BreakerState) => {
          const log =
            to === 'open'
              ? (obj: object, msg: string): void => this.#log.warn(obj, msg)
              : (obj: object, msg: string): void => this.#log.info(obj, msg);
          log({ provider: providerId, from, to }, 'circuit breaker state change');
        },
      });
      this.#breakers.set(providerId, breaker);
    }
    return breaker;
  }

  /** State of every breaker created so far (a provider never called has none yet = closed). */
  snapshot(): { id: string; snapshot: BreakerSnapshot }[] {
    return [...this.#breakers].map(([id, breaker]) => ({ id, snapshot: breaker.snapshot() }));
  }
}

const FALLBACK_STATUSES = new Set([401, 403, 404, 408, 409, 425, 429]);

/**
 * Whether another provider might succeed where this one failed: transport failures, timeouts,
 * 5xx, rate limiting, and provider-side configuration problems (our key rejected, model not
 * found upstream). A 400/422/413 is the request's own fault and every provider would reject it.
 */
export function shouldFallback(error: UpstreamError): boolean {
  if (error.kind === 'aborted') return false;
  if (error.kind !== 'http') return true;
  const status = error.status ?? 0;
  return status >= 500 || FALLBACK_STATUSES.has(status);
}

/** What one attempt returns: a live upstream response plus whatever the caller read from it. */
export type AttemptResult<T> =
  | {
      ok: true;
      response: UpstreamResponse;
      value: T;
      release: () => void;
      /** Time to response headers / first byte; feeds the `gk/fast` EWMA. Defaults to the attempt's duration. */
      latencyMs?: number | undefined;
    }
  | { ok: false; error: UpstreamError };

export interface Candidate {
  readonly publicId: string;
  readonly provider: { readonly id: string };
}

export interface UpstreamContext {
  breakers: BreakerRegistry;
  retry: RetryPolicy;
  /** Budget (ms) for starting attempts across all retries and fallbacks. */
  deadlineMs: number;
  latency: LatencyTracker;
  /** Called for every failed attempt, e.g. to log metadata. */
  onFailure?: ((model: Candidate, error: UpstreamError) => void) | undefined;
  onSkip?: ((model: Candidate) => void) | undefined;
  /** Called once per attempt outcome (and per skipped/simulated candidate), for the debug trace. */
  onAttempt?: ((model: Candidate, outcome: string, ms: number) => void) | undefined;
  /**
   * Fault injection (`x-gatekeeper-fault: provider_down`, debug-trace keys only): the first
   * candidate fails with a synthetic 503 without being called, is never reported to its circuit
   * breaker (a visitor must not be able to open a real breaker) and is not retried.
   */
  simulateFirstDown?: boolean | undefined;
  now?: (() => number) | undefined;
}

/** A short, stable label for an attempt failure, e.g. `http_503`, `timeout`. */
export function failureLabel(error: UpstreamError): string {
  return error.kind === 'http' ? `http_${error.status ?? 0}` : error.kind;
}

export type CandidateOutcome<M extends Candidate, T> =
  | { ok: true; model: M; index: number; attempts: number; value: T }
  | {
      ok: false;
      /** Undefined when no call was made at all (every candidate skipped by an open breaker). */
      error: UpstreamError | undefined;
      /** The last candidate actually called, if any. */
      model: M | undefined;
      attempts: number;
    };

export async function runCandidates<M extends Candidate, T>(
  candidates: readonly M[],
  ctx: UpstreamContext,
  signal: AbortSignal,
  attempt: (model: M, signal: AbortSignal | undefined) => Promise<AttemptResult<T>>,
): Promise<CandidateOutcome<M, T>> {
  const now = ctx.now ?? Date.now;
  const deadlineAt = now() + ctx.deadlineMs;
  let attempts = 0;
  let lastError: UpstreamError | undefined;
  let lastModel: M | undefined;
  const abortedOutcome = (): CandidateOutcome<M, T> => ({
    ok: false,
    error: new UpstreamError('aborted', 'Request aborted by the caller'),
    model: lastModel,
    attempts,
  });
  // Internal marker returned from an attempt when the breaker denies a (re)try; never surfaced.
  const denied = new UpstreamError('aborted', 'circuit breaker denied the attempt');

  for (const [index, model] of candidates.entries()) {
    if (signal.aborted) return abortedOutcome();
    // Out of time: no call can start, so keep the last real error instead of inventing a timeout.
    if (now() >= deadlineAt) break;
    if (index === 0 && ctx.simulateFirstDown === true) {
      ctx.onAttempt?.(model, 'simulated_503', 0);
      lastError = new UpstreamError('http', 'Simulated provider outage', { status: 503 });
      continue;
    }
    const breaker = ctx.breakers.for(model.provider.id);

    const slot: {
      held: { value: T; release: () => void } | undefined;
      calls: number;
      denied: boolean;
      lastFailure: UpstreamError | undefined;
    } = { held: undefined, calls: 0, denied: false, lastFailure: undefined };

    const outcome = await withRetries(
      async (attemptSignal) => {
        // A fresh permit for every real call: a retry must not ride on a stale (or probe) permit.
        const permit = breaker.tryAcquire();
        if (!permit) {
          slot.denied = true;
          return { ok: false, error: denied };
        }
        slot.calls += 1;
        lastModel = model;
        const started = performance.now();
        let reported: BreakerOutcome = 'ignored';
        try {
          const r = await attempt(model, attemptSignal);
          if (signal.aborted) {
            // The caller is gone: this says nothing about the provider's health.
            if (r.ok) r.release();
            ctx.onAttempt?.(model, 'aborted', performance.now() - started);
            return {
              ok: false,
              error: new UpstreamError('aborted', 'Request aborted by the caller'),
            };
          }
          if (!r.ok) {
            slot.held = undefined;
            slot.lastFailure = r.error;
            reported = outcomeOf(r);
            ctx.onFailure?.(model, r.error);
            ctx.onAttempt?.(model, failureLabel(r.error), performance.now() - started);
            return r;
          }
          slot.held = { value: r.value, release: r.release };
          reported = 'success';
          ctx.latency.observe(model.publicId, r.latencyMs ?? performance.now() - started);
          ctx.onAttempt?.(model, 'ok', performance.now() - started);
          return r.response;
        } finally {
          breaker.report(permit, reported);
        }
      },
      ctx.retry,
      deadlineAt,
      { signal, now },
    );
    attempts += slot.calls;

    if (signal.aborted) {
      slot.held?.release();
      return abortedOutcome();
    }
    const { result } = outcome;
    if (result.ok && slot.held) {
      return { ok: true, model, index, attempts, value: slot.held.value };
    }
    slot.held?.release();

    if (slot.denied) {
      if (slot.calls === 0) {
        ctx.onSkip?.(model);
        ctx.onAttempt?.(model, 'skipped_circuit_open', 0);
        continue;
      }
      // The breaker opened during our retries: keep this candidate's last real failure.
      lastError = slot.lastFailure ?? lastError;
      if (lastError && !shouldFallback(lastError)) break;
      continue;
    }
    // Deadline passed before any call could start.
    if (slot.calls === 0) break;
    if (result.ok) continue;

    lastError = result.error;
    if (!shouldFallback(lastError)) break;
  }
  return { ok: false, error: lastError, model: lastModel, attempts };
}
