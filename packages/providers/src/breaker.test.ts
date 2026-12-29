import { describe, expect, it } from 'vitest';
import { CircuitBreaker, UpstreamError, countsAsBreakerFailure, outcomeOf } from './index.ts';
import type { BreakerPermit, BreakerState, ChatResult } from './index.ts';

function make() {
  let t = 0;
  const changes: string[] = [];
  const breaker = new CircuitBreaker({
    failureThreshold: 3,
    windowMs: 1000,
    cooldownMs: 500,
    now: () => t,
    onStateChange: (from: BreakerState, to: BreakerState) => changes.push(`${from}>${to}`),
  });
  return {
    breaker,
    changes,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function acquire(b: CircuitBreaker): BreakerPermit {
  const permit = b.tryAcquire();
  if (!permit) throw new Error('expected a permit');
  return permit;
}

const fail3 = (b: CircuitBreaker): void => {
  for (let i = 0; i < 3; i++) b.report(acquire(b), 'failure');
};

describe('CircuitBreaker', () => {
  it('opens after the threshold of failures within the window', () => {
    const { breaker, changes } = make();
    fail3(breaker);
    expect(breaker.snapshot().state).toBe('open');
    expect(breaker.tryAcquire()).toBeNull();
    expect(changes).toEqual(['closed>open']);
  });

  it('forgets failures older than the window', () => {
    const { breaker, advance } = make();
    breaker.report(acquire(breaker), 'failure');
    breaker.report(acquire(breaker), 'failure');
    advance(1001);
    breaker.report(acquire(breaker), 'failure');
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', recentFailures: 1 });
  });

  it('allows exactly one probe after the cooldown; success closes and resets', () => {
    const { breaker, changes, advance } = make();
    fail3(breaker);
    advance(499);
    expect(breaker.tryAcquire()).toBeNull();
    advance(1);
    const probe = acquire(breaker);
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', probeInFlight: true });
    expect(breaker.tryAcquire()).toBeNull();
    expect(breaker.tryAcquire()).toBeNull();
    breaker.report(probe, 'success');
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', recentFailures: 0 });
    expect(breaker.tryAcquire()).not.toBeNull();
    expect(changes).toEqual(['closed>open', 'open>half_open', 'half_open>closed']);
  });

  it('re-opens with a fresh cooldown when the probe fails', () => {
    const { breaker, advance } = make();
    fail3(breaker);
    advance(500);
    breaker.report(acquire(breaker), 'failure');
    expect(breaker.snapshot().state).toBe('open');
    advance(499);
    expect(breaker.tryAcquire()).toBeNull();
    advance(1);
    expect(breaker.tryAcquire()).not.toBeNull();
  });

  it('frees the probe slot without changing state on a non-counting outcome', () => {
    const { breaker, advance } = make();
    fail3(breaker);
    advance(500);
    const probe = acquire(breaker);
    breaker.report(probe, 'ignored');
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', probeInFlight: false });
    expect(breaker.tryAcquire()).not.toBeNull();
    expect(breaker.tryAcquire()).toBeNull();
  });

  it('ignores stale permits: only the live probe permit changes half-open state', () => {
    const { breaker, advance } = make();
    const slow = acquire(breaker); // admitted while closed, still in flight
    const slowFail = acquire(breaker);
    fail3(breaker);
    advance(500);
    const probe = acquire(breaker);

    // Late results from the closed era must neither close nor release the probe.
    breaker.report(slow, 'success');
    breaker.report(slow, 'ignored');
    breaker.report(slowFail, 'failure');
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', probeInFlight: true });
    expect(breaker.tryAcquire()).toBeNull();

    breaker.report(probe, 'success');
    expect(breaker.snapshot().state).toBe('closed');

    // A probe permit from an earlier half-open cannot act later, nor be reused.
    breaker.report(probe, 'failure');
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', recentFailures: 0 });
    fail3(breaker);
    advance(500);
    const probe2 = acquire(breaker);
    breaker.report(probe, 'success');
    expect(breaker.snapshot()).toMatchObject({ state: 'half_open', probeInFlight: true });
    breaker.report(probe2, 'success');
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('still counts failures from earlier permits while closed, and ignores them once open', () => {
    const { breaker } = make();
    const a = acquire(breaker);
    const b = acquire(breaker);
    breaker.report(acquire(breaker), 'failure');
    breaker.report(acquire(breaker), 'failure');
    breaker.report(a, 'failure');
    expect(breaker.snapshot().state).toBe('open');
    breaker.report(b, 'failure');
    expect(breaker.snapshot()).toMatchObject({ state: 'open', recentFailures: 0 });
  });

  it('classifies which results count as failures', () => {
    const http = (status: number): ChatResult => ({
      ok: false,
      error: new UpstreamError('http', 'x', { status }),
    });
    expect(outcomeOf(http(503))).toBe('failure');
    expect(outcomeOf(http(529))).toBe('failure');
    expect(outcomeOf(http(429))).toBe('failure');
    expect(outcomeOf(http(400))).toBe('ignored');
    expect(outcomeOf(http(408))).toBe('ignored');
    expect(outcomeOf({ ok: false, error: new UpstreamError('aborted', 'x') })).toBe('ignored');
    expect(outcomeOf({ ok: true } as unknown as ChatResult)).toBe('success');
    expect(countsAsBreakerFailure(new UpstreamError('timeout', 'x'))).toBe(true);
    expect(countsAsBreakerFailure(new UpstreamError('network', 'x'))).toBe(true);
  });
});
