import { describe, expect, it, vi } from 'vitest';
import type { PgPoolLike } from '@gatekeeper/semcache';
import { timeboxedPool } from './setup.ts';

function fakePool() {
  const queries: string[] = [];
  const release = vi.fn<(err?: Error) => void>();
  const pool = {
    query: vi.fn(() => Promise.resolve({ rows: [] })),
    connect: () =>
      Promise.resolve({
        query: (text: string) => {
          queries.push(text);
          return Promise.resolve({ rows: [] });
        },
        release,
      }),
  } as unknown as PgPoolLike;
  return { pool, queries, release };
}

describe('timeboxedPool', () => {
  it('sets a statement_timeout right after BEGIN', async () => {
    const { pool, queries } = fakePool();
    const client = await timeboxedPool(pool, 100).connect();
    await client.query('BEGIN');
    await client.query('SELECT 1');
    expect(queries).toEqual(['BEGIN', 'SET LOCAL statement_timeout = 100', 'SELECT 1']);
  });

  it('returns a fast connection to the pool and destroys a slow one', async () => {
    const fast = fakePool();
    (await timeboxedPool(fast.pool, 1000).connect()).release();
    expect(fast.release).toHaveBeenCalledWith(undefined);

    const slow = fakePool();
    const client = await timeboxedPool(slow.pool, 5).connect();
    await new Promise((r) => setTimeout(r, 20));
    client.release();
    expect(slow.release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });
});
