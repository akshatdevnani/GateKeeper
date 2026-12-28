import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createLastUsedTracker } from './database.ts';

const log = { error: () => undefined, info: () => undefined, warn: () => undefined };

describe('last_used_at tracker', () => {
  it('serialises flushes and retries ids from a failed flush once more at shutdown', async () => {
    const writes: string[][] = [];
    const releases: Array<(err?: Error) => void> = [];
    const pool = {
      query: (_sql: string, params: [string[]]) => {
        writes.push([...params[0]]);
        return new Promise<void>((resolve, reject) => {
          releases.push((err) => (err ? reject(err) : resolve()));
        });
      },
    } as unknown as pg.Pool;
    const tracker = createLastUsedTracker(pool, log, 3_600_000);

    tracker.mark('a');
    const first = tracker.flush(); // in flight and about to fail
    await Promise.resolve();
    tracker.mark('b');
    tracker.stop();
    const shutdown = tracker.flush(); // must wait for the first one, not overlap it
    await new Promise((r) => setTimeout(r, 5));
    expect(writes).toEqual([['a']]);

    releases[0]?.(new Error('db down'));
    await first;
    await new Promise((r) => setTimeout(r, 5));
    expect(writes.map((w) => [...w].sort())).toEqual([['a'], ['a', 'b']]);
    releases[1]?.();
    await shutdown;

    // Nothing left: one final attempt, no endless retry.
    await tracker.flush();
    expect(writes).toHaveLength(2);
  });
});
