import { describe, expect, it } from 'vitest';
import { createInflightTracker } from './inflight.ts';

describe('inflight tracker', () => {
  it('drain resolves immediately when nothing is in flight', async () => {
    await expect(createInflightTracker().drain(1000)).resolves.toBe(true);
  });

  it('drain waits until every request has been released', async () => {
    const tracker = createInflightTracker();
    const a = tracker.begin();
    const b = tracker.begin();
    let drained = false;
    const waiting = tracker.drain(5000).then((ok) => (drained = ok));
    a();
    await Promise.resolve();
    expect(drained).toBe(false);
    b();
    await waiting;
    expect(drained).toBe(true);
    expect(tracker.size()).toBe(0);
  });

  it('release is idempotent and drain gives up at its deadline', async () => {
    const tracker = createInflightTracker();
    const release = tracker.begin();
    tracker.begin();
    release();
    release();
    expect(tracker.size()).toBe(1);
    await expect(tracker.drain(20)).resolves.toBe(false);
  });
});
