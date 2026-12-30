/**
 * Unit tests for the candidate loop: fresh breaker permits per real attempt, deadline handling,
 * caller aborts, and what the outcome reports as the last model called.
 */
import { UpstreamError } from '@gatekeeper/providers';
import type { UpstreamResponse } from '@gatekeeper/providers';
import { describe, expect, it } from 'vitest';
import { LatencyTracker } from '../latency.ts';
import { BreakerRegistry, runCandidates } from './upstream.ts';
import type { AttemptResult, UpstreamContext } from './upstream.ts';

const quiet = { warn() {}, info() {} };
const model = (id: string): { publicId: string; provider: { id: string } } => ({
  publicId: `${id}/m`,
  provider: { id },
});
const fake = { ok: true } as UpstreamResponse;
const ok = (latencyMs?: number): AttemptResult<string> => ({
  ok: true,
  response: fake,
  value: 'v',
  release: () => undefined,
  latencyMs,
});
const fail = (status: number): AttemptResult<string> => ({
  ok: false,
  error: new UpstreamError('http', 'x', { status }),
});

function setup(
  over: Partial<UpstreamContext> = {},
  threshold = 100,
): { ctx: UpstreamContext; breakers: BreakerRegistry; latency: LatencyTracker } {
  const breakers = new BreakerRegistry(
    { failureThreshold: threshold, windowMs: 60_000, cooldownMs: 60_000 },
    quiet,
  );
  const latency = new LatencyTracker();
  return {
    breakers,
    latency,
    ctx: {
      breakers,
      latency,
      retry: { maxRetries: 2, baseMs: 1, capMs: 2 },
      deadlineMs: 10_000,
      ...over,
    },
  };
}

describe('runCandidates', () => {
  it('stops retrying a candidate whose breaker opens mid-retries and keeps its real failure', async () => {
    const { ctx } = setup({}, 1);
    const calls: string[] = [];
    const out = await runCandidates(
      [model('a'), model('b')],
      ctx,
      new AbortController().signal,
      (m) => {
        calls.push(m.provider.id);
        return Promise.resolve(m.provider.id === 'a' ? fail(503) : ok());
      },
    );
    // One failure opens a's breaker; the retry is denied a fresh permit, so b serves.
    expect(calls).toEqual(['a', 'b']);
    expect(out).toMatchObject({ ok: true, index: 1, attempts: 2 });
  });

  it('keeps the last real error when the breaker denies the retry and nothing else serves', async () => {
    const { ctx } = setup({}, 1);
    const out = await runCandidates([model('a')], ctx, new AbortController().signal, () =>
      Promise.resolve(fail(503)),
    );
    expect(out).toMatchObject({ ok: false, attempts: 1 });
    if (!out.ok) expect(out.error).toMatchObject({ kind: 'http', status: 503 });
  });

  it('reports no model and no error when every breaker is open', async () => {
    const { ctx, breakers } = setup({}, 1);
    const permit = breakers.for('a').tryAcquire();
    if (permit) breakers.for('a').report(permit, 'failure');
    const out = await runCandidates([model('a')], ctx, new AbortController().signal, () =>
      Promise.resolve(ok()),
    );
    expect(out).toEqual({ ok: false, error: undefined, model: undefined, attempts: 0 });
  });

  it('does not start a call after the deadline and keeps the previous real error', async () => {
    let clock = 0;
    const { ctx } = setup({ now: () => clock, deadlineMs: 100 });
    const out = await runCandidates(
      [model('a'), model('b')],
      ctx,
      new AbortController().signal,
      (m) => {
        clock += 200;
        return Promise.resolve(m.provider.id === 'a' ? fail(503) : ok());
      },
    );
    expect(out).toMatchObject({ ok: false, attempts: 1 });
    if (!out.ok) {
      expect(out.error).toMatchObject({ kind: 'http', status: 503 });
      expect(out.model?.provider.id).toBe('a');
    }
  });

  it('a caller abort is not recorded against the breaker and releases the response', async () => {
    const { ctx, breakers } = setup({}, 1);
    const controller = new AbortController();
    let released = false;
    const out = await runCandidates([model('a')], ctx, controller.signal, () => {
      controller.abort();
      return Promise.resolve({ ...ok(), release: () => (released = true) });
    });
    expect(released).toBe(true);
    expect(out).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    expect(breakers.for('a').snapshot().state).toBe('closed');
    // A failure on an aborted call must not count either.
    const second = new AbortController();
    await runCandidates([model('a')], ctx, second.signal, () => {
      second.abort();
      return Promise.resolve(fail(503));
    });
    expect(breakers.for('a').snapshot()).toMatchObject({ state: 'closed', recentFailures: 0 });
  });

  it('releases a half-open probe permit when the attempt throws', async () => {
    let clock = 0;
    const breakers = new BreakerRegistry(
      { failureThreshold: 1, windowMs: 60_000, cooldownMs: 1000 },
      quiet,
      () => clock,
    );
    const breaker = breakers.for('a');
    const first = breaker.tryAcquire();
    if (first) breaker.report(first, 'failure');
    clock = 5000;
    const ctx: UpstreamContext = {
      breakers,
      latency: new LatencyTracker(),
      retry: { maxRetries: 0, baseMs: 1, capMs: 1 },
      deadlineMs: 10_000,
    };
    await expect(
      runCandidates([model('a')], ctx, new AbortController().signal, () =>
        Promise.reject(new Error('boom')),
      ),
    ).rejects.toThrow('boom');
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', probeInFlight: false });
  });

  it('feeds the EWMA with the attempt-reported latency, only on success', async () => {
    const { ctx, latency } = setup();
    await runCandidates([model('a')], ctx, new AbortController().signal, () =>
      Promise.resolve(ok(42)),
    );
    expect(latency.get('a/m')).toBe(42);
    await runCandidates(
      [model('b')],
      { ...ctx, retry: { maxRetries: 0, baseMs: 1, capMs: 1 } },
      new AbortController().signal,
      () => Promise.resolve(fail(503)),
    );
    expect(latency.get('b/m')).toBeUndefined();
  });

  it('simulates the first candidate down without calling it, retrying it or touching its breaker', async () => {
    const { ctx, breakers } = setup({ simulateFirstDown: true }, 1);
    const calls: string[] = [];
    const seen: string[] = [];
    const out = await runCandidates(
      [model('a'), model('b')],
      { ...ctx, onAttempt: (m, outcome) => seen.push(`${m.provider.id}:${outcome}`) },
      new AbortController().signal,
      (m) => {
        calls.push(m.provider.id);
        return Promise.resolve(ok());
      },
    );
    expect(calls).toEqual(['b']);
    expect(out).toMatchObject({ ok: true, index: 1, attempts: 1 });
    expect(seen).toEqual(['a:simulated_503', 'b:ok']);
    // Threshold is 1: a single reported failure would have opened it, and no breaker was created.
    expect(breakers.snapshot().map((b) => b.id)).toEqual(['b']);
    expect(breakers.for('a').snapshot()).toMatchObject({ state: 'closed', recentFailures: 0 });
  });

  it('a simulated outage with nothing to fall back to reports a 503 and no model', async () => {
    const { ctx } = setup({ simulateFirstDown: true });
    const out = await runCandidates([model('a')], ctx, new AbortController().signal, () =>
      Promise.resolve(ok()),
    );
    expect(out).toMatchObject({ ok: false, model: undefined, attempts: 0 });
    expect(out.ok ? undefined : out.error).toMatchObject({ kind: 'http', status: 503 });
  });

  it('reports attempt outcomes with stable labels', async () => {
    const { ctx } = setup({}, 1);
    const seen: string[] = [];
    await runCandidates(
      [model('a'), model('b')],
      { ...ctx, onAttempt: (m, outcome) => seen.push(`${m.provider.id}:${outcome}`) },
      new AbortController().signal,
      (m) => Promise.resolve(m.provider.id === 'a' ? fail(503) : ok()),
    );
    // a's breaker opened on the first failure, so its retries are denied (no extra attempt).
    expect(seen).toEqual(['a:http_503', 'b:ok']);
  });
});
