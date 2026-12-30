import type { Redis } from 'ioredis';

export interface IpLimiterOptions {
  /** Requests allowed per window and key unless `hit` overrides it. */
  limit: number;
  windowMs?: number;
  /** The shared Redis connection, if any. */
  redis: () => Redis | undefined;
  /** False while Redis is degraded: skip it instead of waiting for a timeout. */
  healthy: () => boolean;
  now?: () => number;
}

export interface IpDecision {
  allowed: boolean;
  retryAfterS: number;
}

export interface IpLimiter {
  hit(name: string, key: string, limit?: number): Promise<IpDecision>;
}

const MAX_LOCAL_ENTRIES = 10_000;

/**
 * Fixed-window counter per (name, key): in Redis (shared by replicas) when it is healthy, in a
 * local map otherwise. A fixed window admits up to 2x the limit across a boundary; that is fine
 * for abuse protection and needs only INCR + PEXPIRE. The local fallback is per replica, so with
 * Redis down N replicas admit up to N x the limit.
 */
export function createIpLimiter(opts: IpLimiterOptions): IpLimiter {
  const windowMs = opts.windowMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const local = new Map<string, { window: number; count: number }>();

  function hitLocal(id: string, window: number): number {
    const entry = local.get(id);
    if (entry && entry.window === window) {
      entry.count += 1;
      return entry.count;
    }
    if (local.size >= MAX_LOCAL_ENTRIES) {
      for (const [k, v] of local) if (v.window !== window) local.delete(k);
      if (local.size >= MAX_LOCAL_ENTRIES) local.clear();
    }
    local.set(id, { window, count: 1 });
    return 1;
  }

  return {
    async hit(name, key, limit = opts.limit) {
      const t = now();
      const window = Math.floor(t / windowMs);
      const id = `${name}:${key}`;
      let count: number | undefined;
      const redis = opts.redis();
      if (redis && opts.healthy()) {
        try {
          const key2 = `gk:ipw:${id}:${window}`;
          const res = await redis
            .multi()
            .incr(key2)
            .pexpire(key2, windowMs * 2)
            .exec();
          const value = res?.[0]?.[1];
          if (typeof value === 'number') count = value;
        } catch {
          count = undefined;
        }
      }
      count ??= hitLocal(id, window);
      return {
        allowed: count <= limit,
        retryAfterS: Math.max(1, Math.ceil(((window + 1) * windowMs - t) / 1000)),
      };
    },
  };
}
