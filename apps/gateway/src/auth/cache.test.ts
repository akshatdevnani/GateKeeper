import { describe, expect, it } from 'vitest';
import { TtlLru, createKeyResolver } from './cache.ts';
import { hashApiKey } from './keys.ts';
import type { KeyRecord } from './store.ts';
import { testRecord } from '../test-support.ts';

describe('TtlLru', () => {
  it('evicts the least recently used entry when full', () => {
    const cache = new TtlLru<number>({ maxEntries: 2, ttlMs: 1000 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.get('a');
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
  });

  it('expires entries after the TTL', () => {
    let now = 0;
    const cache = new TtlLru<number>({ maxEntries: 5, ttlMs: 100, now: () => now });
    cache.set('a', 1);
    now = 99;
    expect(cache.get('a')).toBe(1);
    now = 100;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});

function setup(records: Record<string, KeyRecord>, delayMs = 0) {
  const state = { calls: 0, fail: false, now: 0 };
  const hashes = new Map(
    Object.entries(records).map(([raw, r]) => [hashApiKey(raw).toString('hex'), r]),
  );
  const resolver = createKeyResolver({
    store: {
      async findKeyByHash(hash) {
        state.calls++;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (state.fail) throw new Error('db down');
        return hashes.get(hash.toString('hex'));
      },
    },
    ttlMs: 1000,
    negativeTtlMs: 100,
    maxEntries: 2,
    negativeMaxEntries: 2,
    now: () => state.now,
  });
  return { state, resolver };
}

describe('key resolver', () => {
  it('coalesces concurrent misses into one store call', async () => {
    const { state, resolver } = setup({ gk_a: testRecord('gk_a') }, 10);
    const hash = hashApiKey('gk_a');
    const results = await Promise.all([resolver.resolve(hash), resolver.resolve(hash)]);
    expect(state.calls).toBe(1);
    expect(results[0]?.keyId).toBe(results[1]?.keyId);
  });

  it('caches positives and negatives with separate TTLs', async () => {
    const { state, resolver } = setup({ gk_a: testRecord('gk_a') });
    await resolver.resolve(hashApiKey('gk_a'));
    await resolver.resolve(hashApiKey('gk_a'));
    await resolver.resolve(hashApiKey('gk_unknown'));
    await resolver.resolve(hashApiKey('gk_unknown'));
    expect(state.calls).toBe(2);
    state.now = 150;
    await resolver.resolve(hashApiKey('gk_unknown'));
    expect(state.calls).toBe(3);
    await resolver.resolve(hashApiKey('gk_a'));
    expect(state.calls).toBe(3);
  });

  it('junk keys cannot evict valid ones', async () => {
    const { state, resolver } = setup({ gk_a: testRecord('gk_a') });
    await resolver.resolve(hashApiKey('gk_a'));
    for (let i = 0; i < 10; i++) await resolver.resolve(hashApiKey(`junk_${i}`));
    const before = state.calls;
    await resolver.resolve(hashApiKey('gk_a'));
    expect(state.calls).toBe(before);
  });

  it('treats revoked keys and disabled tenants as unknown', async () => {
    const { resolver } = setup({
      gk_r: testRecord('gk_r', { revoked: true }),
      gk_d: testRecord('gk_d', { tenantDisabled: true }),
    });
    expect(await resolver.resolve(hashApiKey('gk_r'))).toBeUndefined();
    expect(await resolver.resolve(hashApiKey('gk_d'))).toBeUndefined();
  });

  it('does not cache store errors', async () => {
    const { state, resolver } = setup({ gk_a: testRecord('gk_a') });
    state.fail = true;
    await expect(resolver.resolve(hashApiKey('gk_a'))).rejects.toThrow('db down');
    state.fail = false;
    expect((await resolver.resolve(hashApiKey('gk_a')))?.keyId).toBeDefined();
  });

  it('evictKeyHash forces a fresh lookup of both positive and negative entries', async () => {
    const { state, resolver } = setup({ gk_a: testRecord('gk_a') }, 10);
    await resolver.resolve(hashApiKey('gk_a'));
    await resolver.resolve(hashApiKey('gk_none'));
    resolver.evictKeyHash(hashApiKey('gk_a'));
    resolver.evictKeyHash(hashApiKey('gk_none'));
    await resolver.resolve(hashApiKey('gk_a'));
    await resolver.resolve(hashApiKey('gk_none'));
    expect(state.calls).toBe(4);
  });

  it('a request after a revoke never gets the result of a lookup that started before it', async () => {
    const hash = hashApiKey('gk_a');
    let revoked = false;
    const gates: Array<() => void> = [];
    const resolver = createKeyResolver({
      store: {
        async findKeyByHash() {
          // Snapshot the state at query time, then answer later (a slow DB round trip).
          const snapshot = revoked;
          await new Promise<void>((resolve) => gates.push(resolve));
          return testRecord('gk_a', { revoked: snapshot });
        },
      },
      ttlMs: 1000,
      negativeTtlMs: 100,
      maxEntries: 5,
    });

    const before = resolver.resolve(hash); // starts the pre-revoke lookup
    revoked = true;
    resolver.evictKeyHash(hash);
    const after = resolver.resolve(hash); // must not join the stale lookup
    expect(gates).toHaveLength(2);
    gates.forEach((release) => release());
    expect(await after).toBeUndefined();
    // The pre-revoke caller crossed an invalidation, so it re-reads too.
    await new Promise((r) => setTimeout(r, 0));
    gates.forEach((release) => release());
    expect(await before).toBeUndefined();
    expect(await resolver.resolve(hash)).toBeUndefined();
  });
});
