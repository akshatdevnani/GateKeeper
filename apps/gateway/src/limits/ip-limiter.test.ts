import { describe, expect, it } from 'vitest';
import { createIpLimiter } from './ip-limiter.ts';

describe('createIpLimiter (no Redis: local fallback)', () => {
  const make = (now: () => number) =>
    createIpLimiter({ limit: 2, redis: () => undefined, healthy: () => false, now });

  it('admits up to the limit per key, then reports Retry-After', async () => {
    const limiter = make(() => 30_000);
    expect((await limiter.hit('a', 'ip1')).allowed).toBe(true);
    expect((await limiter.hit('a', 'ip1')).allowed).toBe(true);
    const third = await limiter.hit('a', 'ip1');
    expect(third).toEqual({ allowed: false, retryAfterS: 30 });
    expect((await limiter.hit('a', 'ip2')).allowed).toBe(true);
    expect((await limiter.hit('b', 'ip1')).allowed).toBe(true);
  });

  it('starts a fresh window and honours a per-call limit', async () => {
    let t = 0;
    const limiter = make(() => t);
    await limiter.hit('a', 'ip');
    await limiter.hit('a', 'ip');
    expect((await limiter.hit('a', 'ip')).allowed).toBe(false);
    t = 60_001;
    expect((await limiter.hit('a', 'ip')).allowed).toBe(true);
    expect((await limiter.hit('a', 'ip2', 1)).allowed).toBe(true);
    expect((await limiter.hit('a', 'ip2', 1)).allowed).toBe(false);
  });
});
