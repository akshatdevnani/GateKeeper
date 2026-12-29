import type { AuthContext, KeyStore } from './store.ts';

interface Entry<V> {
  value: V;
  expiresAt: number;
}

/** LRU + TTL on top of Map insertion order: a hit re-inserts the entry at the tail. */
export class TtlLru<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { maxEntries: number; ttlMs: number; now?: () => number }) {
    this.maxEntries = opts.maxEntries;
    this.ttlMs = opts.ttlMs;
    this.now = opts.now ?? Date.now;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface KeyResolverOptions {
  store: KeyStore;
  ttlMs: number;
  negativeTtlMs: number;
  maxEntries: number;
  /** Junk keys must not evict valid ones, so negative results get their own small cache. */
  negativeMaxEntries?: number;
  now?: () => number;
}

export interface KeyResolver {
  /** Valid context, or undefined for unknown, revoked or disabled-tenant keys. Throws if the store does. */
  resolve(hash: Buffer): Promise<AuthContext | undefined>;
  /** Drops a key from both caches and forgets any lookup in flight (local revocation). */
  evictKeyHash(hash: Buffer): void;
}

/**
 * Caches key lookups by the hex hash (never the raw key) and coalesces concurrent misses for
 * the same hash into one store call. Store errors are never cached.
 */
export function createKeyResolver(opts: KeyResolverOptions): KeyResolver {
  const clock = opts.now ? { now: opts.now } : {};
  const positive = new TtlLru<AuthContext>({
    maxEntries: opts.maxEntries,
    ttlMs: opts.ttlMs,
    ...clock,
  });
  const negative = new TtlLru<true>({
    maxEntries: opts.negativeMaxEntries ?? 1000,
    ttlMs: opts.negativeTtlMs,
    ...clock,
  });
  const inflight = new Map<string, Promise<AuthContext | undefined>>();
  // Bumped on every eviction. A lookup that started before a bump may hold pre-revoke data: it
  // is neither cached nor returned to callers that began after the bump (they re-read).
  let epoch = 0;
  const MAX_REREADS = 3;

  async function load(hex: string, hash: Buffer): Promise<AuthContext | undefined> {
    const startedAt = epoch;
    const record = await opts.store.findKeyByHash(hash);
    const context: AuthContext | undefined =
      record && !record.revoked && !record.tenantDisabled ? toContext(record) : undefined;
    if (startedAt === epoch) {
      if (context) positive.set(hex, context);
      else negative.set(hex, true);
    }
    return context;
  }

  function lookup(hex: string, hash: Buffer): Promise<AuthContext | undefined> {
    const hit = positive.get(hex);
    if (hit) return Promise.resolve(hit);
    if (negative.get(hex)) return Promise.resolve(undefined);
    let pending = inflight.get(hex);
    if (!pending) {
      const created: Promise<AuthContext | undefined> = load(hex, hash).finally(() => {
        if (inflight.get(hex) === created) inflight.delete(hex);
      });
      pending = created;
      inflight.set(hex, created);
    }
    return pending;
  }

  return {
    async resolve(hash) {
      const hex = hash.toString('hex');
      let result: AuthContext | undefined;
      for (let attempt = 0; attempt <= MAX_REREADS; attempt++) {
        const startedAt = epoch;
        result = await lookup(hex, hash);
        if (startedAt === epoch) return result;
      }
      return result;
    },
    evictKeyHash(hash) {
      const hex = hash.toString('hex');
      epoch++;
      positive.delete(hex);
      negative.delete(hex);
      inflight.delete(hex);
    },
  };
}

function toContext(record: AuthContext): AuthContext {
  return {
    keyId: record.keyId,
    keyPrefix: record.keyPrefix,
    tenantId: record.tenantId,
    plan: record.plan,
    rpm: record.rpm,
    burst: record.burst,
    monthlyBudgetMicros: record.monthlyBudgetMicros,
    debugTrace: record.debugTrace,
    promptLogging: record.promptLogging,
    cacheExact: record.cacheExact,
    cacheSemantic: record.cacheSemantic,
  };
}
