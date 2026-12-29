/**
 * Rate limits and monthly budgets for the gateway (Section C, ADR-009).
 *
 * Normal path: one Redis Lua call per request (`@gatekeeper/ratelimit`) that refills the key's
 * token bucket, checks the tenant's monthly budget and, only if both pass, takes a token and
 * reserves the estimated maximum cost. When the request's usage is recorded the reservation is
 * settled with `settle` (actual - reserved, so a failed call releases everything).
 *
 * Degraded path (no `REDIS_URL`, Redis down, or a call that fails or times out): a per-replica
 * `LocalBucket` at `rpm / replicas` and a budget check against the last known spend plus this
 * replica's own in-flight reservations. Reconcile deltas that cannot reach Redis are coalesced per
 * tenant and month in a bounded queue and replayed when Redis answers again.
 *
 * Redis problems never reach the client: every failure ends in the local path.
 */
import type pg from 'pg';
import { Redis } from 'ioredis';
import { LocalBucket, createRateLimiter, monthOf } from '@gatekeeper/ratelimit';
import type { RateLimiter } from '@gatekeeper/ratelimit';

export type RedisState = 'ok' | 'degraded' | 'disabled';

export interface LimitsLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface LimitsOptions {
  /** Absent = local mode. */
  redisUrl: string | undefined;
  redisCommandTimeoutMs: number;
  replicas: number;
  log: LimitsLogger;
  /** Source of truth for rebuilding a missing spend counter; without it a rebuild starts at 0. */
  pool?: Pick<pg.Pool, 'query'> | undefined;
}

/** What a settled request must remember; held by the caller until its usage is recorded. */
export interface Reservation {
  readonly tenantId: string;
  readonly month: string;
  readonly reservedMicros: bigint;
  /** Where the reservation was taken: a local one never reached Redis. */
  readonly via: 'redis' | 'local';
}

export interface AdmitInput {
  tenantId: string;
  keyId: string;
  rpm: number;
  burst: number;
  budgetMicros: bigint;
  reserveMicros: bigint;
  /** The request's start time: fixes the budget month, so a request never straddles two months. */
  at: Date;
}

export type Decision =
  | {
      allowed: true;
      reservation: Reservation;
      limit: number;
      remaining: number;
      resetMs: number;
    }
  | {
      allowed: false;
      reason: 'rate' | 'budget';
      limit: number;
      remaining: number;
      /** Rate: until a token exists. Budget: until the next UTC month starts. */
      retryAfterMs: number;
      resetMs: number;
    };

export interface Limits {
  admit(input: AdmitInput): Promise<Decision>;
  /** Settles a reservation against the real cost. Never throws; completion is awaited by `close`. */
  settle(reservation: Reservation, actualMicros: bigint): void;
  state(): RedisState;
  /** The Redis connection shared with the exact cache; undefined when REDIS_URL is not set. */
  readonly redis: Redis | undefined;
  /** Connects (bounded wait). Never rejects. */
  ready(): Promise<void>;
  /** Waits for in-flight settlements, then closes Redis. */
  close(): Promise<void>;
  snapshot(): { localAdmits: number; degradedTransitions: number; queuedDeltas: number };
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const CONNECT_WAIT_MS = 2000;
const MAINTAIN_INTERVAL_MS = 2000;
const BASELINE_RETRY_MS = 5000;
const MAX_QUEUED = 10_000;
const MAX_LOCAL_ENTRIES = 50_000;

interface TenantSpend {
  /** Last spend seen from Redis, Postgres or local settlements (reservations included for Redis). */
  lastKnown: bigint;
  /** Reservations taken locally and not settled yet; Redis has never seen them. */
  localInflight: bigint;
  /**
   * Actual cost settled locally while no baseline is known. Until Redis or Postgres has given a
   * baseline, the local budget view is only `localActual + localInflight` (provisional: it
   * under-counts spend from before this process started, which fails open for a short time).
   */
  localActual: bigint;
  /** True once `lastKnown` came from Redis or Postgres; a failed read never sets it. */
  known: boolean;
  /** A failed baseline read is retried at most once per BASELINE_RETRY_MS per tenant and month. */
  nextLoadAt: number;
}

interface QueuedDelta {
  tenantId: string;
  month: string;
  delta: bigint;
}

class RebuildError extends Error {
  constructor(cause: unknown) {
    super('spend rebuild failed', { cause });
    this.name = 'RebuildError';
  }
}

function clampMicros(value: bigint): bigint {
  return value < 0n ? 0n : value > MAX_SAFE ? MAX_SAFE : value;
}

export function monthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function nextMonthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createLimits(opts: LimitsOptions): Limits {
  const { log } = opts;
  const replicas = Math.max(1, opts.replicas);
  // A command that times out is ambiguous: Redis may still have executed it. We do not build
  // reservation ids to dedupe, so a timed-out admit can leave an unreleased reservation and a
  // timed-out reconcile can double-apply or lose a delta. The error is fail-closed and bounded:
  // spend may be over-counted until the next rebuild from Postgres (see docs/LIMITATIONS).
  // `autoResendUnfulfilledCommands: false` stops ioredis from replaying commands after a reconnect,
  // which would add a second, invisible duplicate.
  const redis = opts.redisUrl
    ? new Redis(opts.redisUrl, {
        lazyConnect: true,
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        maxRetriesPerRequest: 1,
        commandTimeout: opts.redisCommandTimeoutMs,
        connectTimeout: CONNECT_WAIT_MS,
        retryStrategy: (times) => Math.min(times * 200, 2000),
      })
    : undefined;
  const limiter: RateLimiter | undefined = redis ? createRateLimiter(redis) : undefined;

  let healthy = false;
  let lastLogged: 'ok' | 'degraded' | undefined;
  let closed = false;
  let recovering: Promise<void> | undefined;
  let localAdmits = 0;
  let degradedTransitions = 0;
  let droppedDeltas = 0;
  const spends = new Map<string, TenantSpend>();
  const loading = new Map<string, Promise<void>>();
  const rebuilding = new Map<string, Promise<void>>();
  const buckets = new Map<string, { bucket: LocalBucket; rpm: number; burst: number }>();
  const queue = new Map<string, QueuedDelta>();
  const pending = new Set<Promise<void>>();

  const markHealthy = (): void => {
    healthy = true;
    if (lastLogged !== 'ok') {
      lastLogged = 'ok';
      log.info({ event: 'redis_ok' }, 'redis available: limits enforced through redis');
    }
  };

  const markUnhealthy = (err?: unknown): void => {
    healthy = false;
    if (lastLogged !== 'degraded') {
      lastLogged = 'degraded';
      degradedTransitions++;
      log.warn(
        { event: 'redis_degraded', reason: err === undefined ? undefined : errorText(err) },
        'redis unavailable: enforcing limits locally per replica until it returns',
      );
    }
  };

  // Admission only uses Redis while `healthy`. Becoming healthy again is the job of `recover`
  // (reconnect event or the maintenance timer), never of a request: queued deltas go first.
  const canTryRedis = (): boolean => !closed && healthy && redis?.status === 'ready';

  const spendOf = (tenantId: string, month: string): TenantSpend => {
    const key = `${tenantId}:${month}`;
    let entry = spends.get(key);
    if (!entry) {
      if (spends.size >= MAX_LOCAL_ENTRIES) {
        for (const [k, v] of spends) {
          if (v.localInflight === 0n) spends.delete(k);
          if (spends.size < MAX_LOCAL_ENTRIES / 2) break;
        }
      }
      entry = { lastKnown: 0n, localInflight: 0n, localActual: 0n, known: false, nextLoadAt: 0 };
      spends.set(key, entry);
    }
    return entry;
  };

  const loadSpend = async (tenantId: string, now: Date): Promise<bigint> => {
    if (!opts.pool) return 0n;
    const res = await opts.pool.query<{ spent: string }>(
      `SELECT COALESCE(SUM(cost_micros), 0)::text AS spent
         FROM usage WHERE tenant_id = $1 AND ts >= $2 AND ts < $3`,
      [tenantId, monthStart(now), nextMonthStart(now)],
    );
    return BigInt(res.rows[0]?.spent ?? '0');
  };

  /** Seeds a missing Redis spend counter from Postgres (`SET NX EX`; a concurrent seeder wins). */
  const rebuild = (tenantId: string, month: string, now: Date): Promise<void> => {
    const key = `${tenantId}:${month}`;
    let task = rebuilding.get(key);
    if (!task) {
      task = (async () => {
        let spent: bigint;
        try {
          spent = await loadSpend(tenantId, now);
        } catch (err) {
          throw new RebuildError(err);
        }
        // Postgres is the source of truth: it already holds every flushed usage row, so queued
        // deltas for this tenant and month would be counted twice. Rows still batched in the usage
        // writer are in neither place; that window is small (one flush interval).
        queue.delete(key);
        await (limiter as RateLimiter).seedSpend(tenantId, month, clampMicros(spent));
      })().finally(() => rebuilding.delete(key));
      rebuilding.set(key, task);
    }
    return task;
  };

  /**
   * Local mode needs a baseline spend from Postgres. A failed read is NOT remembered as known:
   * it is retried on a later request (at most every BASELINE_RETRY_MS), and meanwhile the budget
   * view is the provisional local one (`localActual + localInflight`).
   */
  const ensureKnown = (tenantId: string, month: string, now: Date): Promise<void> => {
    const state = spendOf(tenantId, month);
    if (state.known) return Promise.resolve();
    const key = `${tenantId}:${month}`;
    let task = loading.get(key);
    if (!task) {
      if (Date.now() < state.nextLoadAt) return Promise.resolve();
      task = (async () => {
        try {
          state.lastKnown = await loadSpend(tenantId, now);
          state.localActual = 0n;
          state.known = true;
        } catch (err) {
          state.nextLoadAt = Date.now() + BASELINE_RETRY_MS;
          log.warn(
            { err: errorText(err) },
            'could not read tenant spend; using the provisional local spend and retrying later',
          );
        }
      })().finally(() => loading.delete(key));
      loading.set(key, task);
    }
    return task;
  };

  const bucketFor = (keyId: string, rpm: number, burst: number): LocalBucket => {
    let entry = buckets.get(keyId);
    if (!entry || entry.rpm !== rpm || entry.burst !== burst) {
      if (buckets.size >= MAX_LOCAL_ENTRIES) {
        const oldest = buckets.keys().next();
        if (!oldest.done) buckets.delete(oldest.value);
      }
      entry = {
        bucket: new LocalBucket({
          rpm: Math.max(1, Math.floor(rpm / replicas)),
          burst: Math.max(1, Math.floor(burst / replicas)),
        }),
        rpm,
        burst,
      };
      buckets.set(keyId, entry);
    }
    return entry.bucket;
  };

  const enqueue = (delta: QueuedDelta): void => {
    const key = `${delta.tenantId}:${delta.month}`;
    const existing = queue.get(key);
    const total = (existing?.delta ?? 0n) + delta.delta;
    if (existing) queue.delete(key);
    if (total === 0n) return;
    if (queue.size >= MAX_QUEUED) {
      const oldest = queue.keys().next();
      if (!oldest.done) queue.delete(oldest.value);
      droppedDeltas++;
      if (droppedDeltas % 1000 === 1) {
        log.warn({ dropped: droppedDeltas }, 'reconcile replay queue is full; dropping the oldest');
      }
    }
    queue.set(key, { ...delta, delta: total });
  };

  /** Drains the queue; false (and unhealthy) if Redis fails midway. Single-flight via `recovering`. */
  const replay = async (): Promise<boolean> => {
    const lim = limiter as RateLimiter;
    for (;;) {
      const next = queue.keys().next();
      if (next.done) return true;
      // Claim the key's CURRENT value and remove it synchronously, so deltas merged in while we
      // await Redis are never deleted or applied twice.
      const entry = queue.get(next.value) as QueuedDelta;
      queue.delete(next.value);
      try {
        // null = the counter is gone: the next admit rebuilds it from Postgres, which has the row.
        await lim.reconcile(entry.tenantId, entry.month, entry.delta);
      } catch (err) {
        enqueue(entry); // merges with anything newer
        markUnhealthy(err);
        return false;
      }
    }
  };

  /**
   * Returns to Redis only after every queued delta has been applied, so a recovered replica never
   * admits against a counter that is missing its own earlier spend. Local reservations still in
   * flight at the handoff are ignored: Redis never saw them and they settle with their full actual
   * cost, so the under-count lasts only as long as those requests (seconds).
   */
  const recover = (): Promise<void> => {
    if (!redis || closed) return Promise.resolve();
    recovering ??= (async () => {
      try {
        if (redis.status !== 'ready') return;
        await redis.ping();
        if (await replay()) markHealthy();
      } catch (err) {
        markUnhealthy(err);
      }
    })().finally(() => {
      recovering = undefined;
    });
    return recovering;
  };

  if (redis) {
    redis.on('ready', () => void recover());
    redis.on('error', (err: unknown) => markUnhealthy(err));
    redis.on('close', () => markUnhealthy());
  }

  const untilNextMonthMs = (at: Date): number =>
    Math.max(1000, nextMonthStart(at).getTime() - at.getTime());

  const admitViaRedis = async (input: AdmitInput, month: string): Promise<Decision | undefined> => {
    const now = input.at;
    const lim = limiter as RateLimiter;
    const call = (): ReturnType<RateLimiter['admit']> =>
      lim.admit({
        tenantId: input.tenantId,
        keyId: input.keyId,
        month,
        rpm: input.rpm,
        burst: input.burst,
        reserveMicros: clampMicros(input.reserveMicros),
        budgetMicros: clampMicros(input.budgetMicros),
      });
    try {
      let result = await call();
      if (result.status === 'missing_spend') {
        await rebuild(input.tenantId, month, now);
        result = await call();
        if (result.status === 'missing_spend')
          throw new Error('spend counter missing after rebuild');
      }
      const state = spendOf(input.tenantId, month);
      state.known = true;
      if (result.status === 'allowed') {
        state.lastKnown = result.spentAfterMicros;
        return {
          allowed: true,
          reservation: {
            tenantId: input.tenantId,
            month,
            reservedMicros: input.reserveMicros,
            via: 'redis',
          },
          limit: input.rpm,
          remaining: result.remaining,
          resetMs: result.resetMs,
        };
      }
      state.lastKnown = result.spentMicros;
      return {
        allowed: false,
        reason: result.reason,
        limit: input.rpm,
        remaining: result.remaining,
        retryAfterMs: result.reason === 'budget' ? untilNextMonthMs(now) : result.retryAfterMs,
        resetMs: result.resetMs,
      };
    } catch (err) {
      if (err instanceof RebuildError) {
        log.warn(
          { err: errorText(err.cause) },
          'spend rebuild from postgres failed; admitting locally',
        );
      } else {
        markUnhealthy(err);
      }
      return undefined;
    }
  };

  const admitLocally = async (input: AdmitInput, month: string): Promise<Decision> => {
    const now = input.at;
    await ensureKnown(input.tenantId, month, now);
    const state = spendOf(input.tenantId, month);
    const bucket = bucketFor(input.keyId, input.rpm, input.burst);
    bucket.setSpent((state.known ? state.lastKnown : state.localActual) + state.localInflight);
    const result = bucket.admit({
      reserveMicros: input.reserveMicros,
      budgetMicros: input.budgetMicros,
    });
    localAdmits++;
    if (!result.allowed) {
      return {
        allowed: false,
        reason: result.reason,
        limit: input.rpm,
        remaining: result.remaining,
        retryAfterMs: result.reason === 'budget' ? untilNextMonthMs(now) : result.retryAfterMs,
        resetMs: result.resetMs,
      };
    }
    state.localInflight += input.reserveMicros;
    return {
      allowed: true,
      reservation: {
        tenantId: input.tenantId,
        month,
        reservedMicros: input.reserveMicros,
        via: 'local',
      },
      limit: input.rpm,
      remaining: result.remaining,
      resetMs: result.resetMs,
    };
  };

  const settleAsync = async (reservation: Reservation, actualMicros: bigint): Promise<void> => {
    const state = spendOf(reservation.tenantId, reservation.month);
    let delta: bigint;
    if (reservation.via === 'local') {
      const left = state.localInflight - reservation.reservedMicros;
      state.localInflight = left < 0n ? 0n : left;
      if (state.known) state.lastKnown += actualMicros;
      else state.localActual += actualMicros;
      // Redis never saw the reservation, so it must receive the whole actual cost.
      delta = actualMicros;
    } else {
      delta = actualMicros - reservation.reservedMicros;
      state.lastKnown += delta;
    }
    if (!limiter || delta === 0n) return;
    if (delta > MAX_SAFE || delta < -MAX_SAFE) {
      log.warn({ tenant_id: reservation.tenantId }, 'reconcile delta out of range; skipped');
      return;
    }
    const entry = { tenantId: reservation.tenantId, month: reservation.month, delta };
    if (canTryRedis()) {
      try {
        // null = the counter is gone; the delta is dropped because the next admit rebuilds the
        // spend from Postgres (a usage row still batched in the writer is missed: a small window).
        await limiter.reconcile(entry.tenantId, entry.month, entry.delta);
        return;
      } catch (err) {
        markUnhealthy(err);
      }
    }
    enqueue(entry);
  };

  const maintain = (): void => {
    if (!redis || closed || healthy || redis.status !== 'ready') return;
    void recover();
  };

  const timer = redis ? setInterval(maintain, MAINTAIN_INTERVAL_MS) : undefined;
  timer?.unref();

  return {
    redis,
    async admit(input) {
      const month = monthOf(input.at);
      if (canTryRedis()) {
        const decision = await admitViaRedis(input, month);
        if (decision) return decision;
      }
      return admitLocally(input, month);
    },

    settle(reservation, actualMicros) {
      const task = settleAsync(reservation, actualMicros).catch((err: unknown) => {
        log.error({ err: errorText(err) }, 'failed to settle a budget reservation');
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    },

    state() {
      if (!redis) return 'disabled';
      return healthy && redis.status === 'ready' ? 'ok' : 'degraded';
    },

    async ready() {
      if (!redis) {
        log.warn(
          { event: 'redis_disabled' },
          'REDIS_URL is not set: rate limits and budgets are enforced locally per replica',
        );
        return;
      }
      let wait: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          redis.connect().catch(() => undefined),
          new Promise<void>((resolve) => {
            wait = setTimeout(resolve, CONNECT_WAIT_MS);
          }),
        ]);
      } finally {
        clearTimeout(wait);
      }
      await recovering;
    },

    async close() {
      if (closed) return;
      await Promise.allSettled([...pending]);
      if (queue.size > 0 && canTryRedis()) await replay();
      closed = true;
      if (timer) clearInterval(timer);
      redis?.disconnect();
    },

    snapshot: () => ({ localAdmits, degradedTransitions, queuedDeltas: queue.size }),
  };
}
