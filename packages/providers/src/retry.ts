/**
 * Retry loop for one provider call (design Week 2, ADR-030). Classifies failures, retries the
 * retryable ones with exponential backoff and full jitter, honours `Retry-After`, and stops as
 * soon as another attempt could not start before the overall deadline. Clock, randomness and
 * sleeping are injectable so tests are deterministic and instant.
 *
 * Streaming note: for streams the caller's `attempt` should include reading up to the first
 * client-visible event, so a failure before the first byte is also retried; this module does not
 * know the difference.
 */
import { UpstreamError } from './types.ts';
import type { ChatResult } from './types.ts';

export interface RetryPolicy {
  /** Retries after the first attempt (2 means 3 attempts in total). */
  maxRetries: number;
  baseMs: number;
  capMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxRetries: 2, baseMs: 200, capMs: 2000 };

export interface RetryDeps {
  /** Caller cancellation (client disconnect). Stops immediately, including during backoff. */
  signal?: AbortSignal | undefined;
  now?: () => number;
  /** Uniform in [0, 1). */
  random?: () => number;
  /** Resolves after `ms`; should reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RetryOutcome {
  result: ChatResult;
  /** Upstream calls actually made (0 if the deadline had already passed). */
  attempts: number;
}

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

/** The retry classification table: network, timeout and the statuses above; never 4xx else. */
export function isRetryable(error: UpstreamError): boolean {
  if (error.kind === 'network' || error.kind === 'timeout') return true;
  return (
    error.kind === 'http' && error.status !== undefined && RETRYABLE_STATUSES.has(error.status)
  );
}

/** `setTimeout` treats delays above 2^31-1 ms as 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.min(ms, MAX_TIMER_MS),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const aborted = (): ChatResult => ({
  ok: false,
  error: new UpstreamError('aborted', 'Request aborted by the caller'),
});

/**
 * Runs `attempt` (1-based attempt number) until it succeeds, fails non-retryably, runs out of
 * retries, or the next wait would pass `deadlineAtMs` (same clock as `deps.now`).
 */
export async function withRetries(
  attempt: (signal: AbortSignal | undefined, attemptNo: number) => Promise<ChatResult>,
  policy: RetryPolicy,
  deadlineAtMs: number,
  deps: RetryDeps = {},
): Promise<RetryOutcome> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const sleep = deps.sleep ?? abortableSleep;
  const { signal } = deps;

  let attempts = 0;
  let last: ChatResult | undefined;
  for (;;) {
    if (signal?.aborted) return { result: aborted(), attempts };
    if (now() >= deadlineAtMs) {
      return {
        result: last ?? {
          ok: false,
          error: new UpstreamError('timeout', 'Deadline exceeded before the upstream call'),
        },
        attempts,
      };
    }
    attempts += 1;
    last = await attempt(signal, attempts);
    if (signal?.aborted) {
      // The caller gave up while the attempt was settling: report an abort (never a provider
      // failure) and release any response that was returned.
      if (last.ok) {
        void last.body.cancel().catch(() => undefined);
        last.dispose();
      }
      return { result: aborted(), attempts };
    }
    if (last.ok) return { result: last, attempts };
    const { error } = last;
    if (!isRetryable(error) || attempts > policy.maxRetries) return { result: last, attempts };

    const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (attempts - 1));
    const jitter = random() * ceiling;
    const wait = Math.max(jitter, (error.retryAfter ?? 0) * 1000);
    if (wait > MAX_TIMER_MS || now() + wait > deadlineAtMs) return { result: last, attempts };
    try {
      await sleep(wait, signal);
    } catch {
      return { result: aborted(), attempts };
    }
  }
}
