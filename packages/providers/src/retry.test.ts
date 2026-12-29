/* eslint-disable @typescript-eslint/require-await -- async stubs match the attempt/sleep signatures */
import { describe, expect, it } from 'vitest';
import { UpstreamError, isRetryable, withRetries } from './index.ts';
import type { ChatResult, RetryPolicy } from './index.ts';

const policy: RetryPolicy = { maxRetries: 2, baseMs: 200, capMs: 2000 };
const ok = { ok: true } as unknown as ChatResult;
const fail = (error: UpstreamError): ChatResult => ({ ok: false, error });
const http = (status: number, retryAfter?: number): UpstreamError =>
  new UpstreamError('http', `HTTP ${status}`, {
    status,
    ...(retryAfter !== undefined && { retryAfter }),
  });

function harness(start = 0) {
  let t = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    deps: {
      now: () => t,
      random: () => 0.5,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    },
  };
}

describe('isRetryable', () => {
  const cases: Array<[string, UpstreamError, boolean]> = [
    ['network', new UpstreamError('network', 'x'), true],
    ['timeout', new UpstreamError('timeout', 'x'), true],
    ['aborted', new UpstreamError('aborted', 'x'), false],
    ...[408, 409, 425, 429, 500, 502, 503, 504, 529].map((s): [string, UpstreamError, boolean] => [
      `http ${s}`,
      http(s),
      true,
    ]),
    ...[400, 401, 403, 404, 413, 422, 418, 501].map((s): [string, UpstreamError, boolean] => [
      `http ${s}`,
      http(s),
      false,
    ]),
  ];
  it.each(cases)('%s -> %s', (_name, error, expected) => {
    expect(isRetryable(error)).toBe(expected);
  });
});

describe('withRetries', () => {
  it('returns the first success without sleeping', async () => {
    const h = harness();
    const out = await withRetries(async () => ok, policy, 10_000, h.deps);
    expect(out).toEqual({ result: ok, attempts: 1 });
    expect(h.sleeps).toEqual([]);
  });

  it('retries with full-jitter backoff up to maxRetries then returns the last error', async () => {
    const h = harness();
    const out = await withRetries(async () => fail(http(503)), policy, 60_000, h.deps);
    expect(out.attempts).toBe(3);
    // random 0.5 * min(2000, 200 * 2^n)
    expect(h.sleeps).toEqual([100, 200]);
    expect(out.result.ok).toBe(false);
  });

  it('caps the jitter ceiling', async () => {
    const h = harness();
    await withRetries(
      async () => fail(http(500)),
      { maxRetries: 4, baseMs: 1000, capMs: 1500 },
      60_000,
      { ...h.deps, random: () => 0.999 },
    );
    expect(Math.max(...h.sleeps)).toBeLessThan(1500);
    expect(h.sleeps.at(-1)).toBeCloseTo(1498.5);
  });

  it('succeeds on a later attempt and reports the attempt count', async () => {
    const h = harness();
    const results = [fail(http(429)), fail(new UpstreamError('network', 'x')), ok];
    const out = await withRetries(
      async () => results.shift() as ChatResult,
      policy,
      60_000,
      h.deps,
    );
    expect(out.result).toBe(ok);
    expect(out.attempts).toBe(3);
  });

  it('does not retry non-retryable errors', async () => {
    const h = harness();
    for (const error of [
      http(400),
      http(401),
      http(403),
      http(404),
      new UpstreamError('aborted', 'x'),
    ]) {
      const out = await withRetries(async () => fail(error), policy, 60_000, h.deps);
      expect(out.attempts).toBe(1);
    }
    expect(h.sleeps).toEqual([]);
  });

  it('waits for Retry-After when it exceeds the jitter', async () => {
    const h = harness();
    const results = [fail(http(429, 2)), ok];
    await withRetries(async () => results.shift() as ChatResult, policy, 60_000, h.deps);
    expect(h.sleeps).toEqual([2000]);
  });

  it('stops retrying when Retry-After would pass the deadline', async () => {
    const h = harness();
    let calls = 0;
    const out = await withRetries(
      async () => {
        calls++;
        return fail(http(429, 30));
      },
      policy,
      10_000,
      h.deps,
    );
    expect(calls).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(out.result.ok === false && out.result.error.status).toBe(429);
  });

  it('starts no attempt after the deadline', async () => {
    const h = harness(5000);
    let calls = 0;
    const out = await withRetries(
      async () => {
        calls++;
        return ok;
      },
      policy,
      5000,
      h.deps,
    );
    expect(calls).toBe(0);
    expect(out.attempts).toBe(0);
    expect(out.result.ok === false && out.result.error.kind).toBe('timeout');
  });

  it('stops immediately when aborted during backoff (real abortable sleep)', async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = withRetries(
      async () => {
        calls++;
        return fail(http(503));
      },
      { maxRetries: 2, baseMs: 5000, capMs: 5000 },
      600_000 + Date.now(),
      { signal: controller.signal, random: () => 0.999 },
    );
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const out = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(calls).toBe(1);
    expect(out.result.ok === false && out.result.error.kind).toBe('aborted');
  });

  it('reports an abort (not the provider error) when the caller aborts while an attempt settles', async () => {
    const controller = new AbortController();
    const h = harness();
    const out = await withRetries(
      async () => {
        controller.abort();
        return fail(new UpstreamError('timeout', 'x'));
      },
      policy,
      60_000,
      { ...h.deps, signal: controller.signal },
    );
    expect(out.attempts).toBe(1);
    expect(out.result.ok === false && out.result.error.kind).toBe('aborted');
    expect(h.sleeps).toEqual([]);
  });

  it('cancels and disposes a successful response that arrives after the caller aborted', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let disposed = false;
    const response = {
      ok: true,
      body: new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      dispose: () => {
        disposed = true;
      },
    } as unknown as ChatResult;
    const out = await withRetries(
      async () => {
        controller.abort();
        return response;
      },
      policy,
      Date.now() + 60_000,
      { signal: controller.signal },
    );
    expect(out.result.ok === false && out.result.error.kind).toBe('aborted');
    expect(cancelled).toBe(true);
    expect(disposed).toBe(true);
  });

  it('never sleeps for more than the timer limit, even with an unbounded deadline', async () => {
    const h = harness();
    let calls = 0;
    const out = await withRetries(
      async () => {
        calls++;
        return fail(http(429, 3_000_000)); // 3e9 ms > 2^31-1
      },
      policy,
      Infinity,
      h.deps,
    );
    expect(calls).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(out.result.ok === false && out.result.error.status).toBe(429);
  });

  it('does not start an attempt when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await withRetries(async () => ok, policy, 60_000, { signal: controller.signal });
    expect(out.attempts).toBe(0);
    expect(out.result.ok === false && out.result.error.kind).toBe('aborted');
  });
});
