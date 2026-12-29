import { CacheEntrySchema } from './entry.ts';
import type { CacheEntry } from './entry.ts';

/** The slice of ioredis that the exact cache needs. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

export interface ExactCacheOptions {
  /** Entry lifetime; default 86400 (24 h). */
  ttlSeconds?: number;
  /** Serialised entries larger than this are not stored; default 65536. */
  maxBytes?: number;
}

/** Redis key for an exact entry. The `{t:<tenant>}` hash tag keeps a tenant's keys in one cluster slot. */
export function exactKey(tenantId: string, hash: string): string {
  return `gk:{t:${tenantId}}:c:${hash}`;
}

/** Exact-match response cache in Redis. Failures degrade to a miss; nothing here throws. */
export class ExactCache {
  readonly #redis: RedisLike;
  readonly #ttlSeconds: number;
  readonly #maxBytes: number;

  constructor(redis: RedisLike, options: ExactCacheOptions = {}) {
    this.#redis = redis;
    this.#ttlSeconds = options.ttlSeconds ?? 86_400;
    this.#maxBytes = options.maxBytes ?? 65_536;
  }

  /** Returns the cached entry, or null on a miss, a Redis error or an invalid stored value. */
  async get(tenantId: string, hash: string): Promise<CacheEntry | null> {
    try {
      const raw = await this.#redis.get(exactKey(tenantId, hash));
      if (raw === null) return null;
      const parsed = CacheEntrySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Stores an entry; returns false when it is too large or Redis failed. */
  async set(tenantId: string, hash: string, entry: CacheEntry): Promise<boolean> {
    try {
      const raw = JSON.stringify(entry);
      if (Buffer.byteLength(raw) > this.#maxBytes) return false;
      await this.#redis.set(exactKey(tenantId, hash), raw, 'EX', this.#ttlSeconds);
      return true;
    } catch {
      return false;
    }
  }
}
