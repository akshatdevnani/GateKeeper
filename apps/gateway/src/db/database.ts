import type pg from 'pg';
import type { KeyStore } from '../auth/store.ts';
import { createPriceBook } from '../pricing/prices.ts';
import type { PriceBook } from '../pricing/prices.ts';
import { loadPriceRows } from '../pricing/repo.ts';
import { MAX_ROWS_PER_INSERT, pgUsageSink } from '../usage/insert.ts';
import { createUsageWriter } from '../usage/writer.ts';
import type { UsageWriter } from '../usage/writer.ts';
import { findKeyByHash, touchKeys } from './repo.ts';

export const PARTITION_LOCK_ID = 4_173_210_002;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 60_000;

export interface DbLogger {
  error(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** Everything the app needs from Postgres, bundled so tests can swap in a fake key store. */
export interface AppDatabase {
  /** Present when the admin routes and /readyz can use a real pool. */
  pool?: pg.Pool | undefined;
  keyStore: KeyStore;
  /** Marks a key as used; flushed to `last_used_at` in batches. */
  touchKey?: ((keyId: string) => void) | undefined;
  /** Queues usage rows for batched insertion. Without it, requests are only logged. */
  usageWriter?: UsageWriter | undefined;
  /** In-memory price list. Without it, cost is recorded as 0. */
  priceBook?: PriceBook | undefined;
  /** Flushes pending work, then releases the pool. */
  close?: (() => Promise<void>) | undefined;
}

/**
 * Batches `last_used_at` writes: auth only adds the key id to a Set, and one UPDATE per interval
 * writes them all. Errors are logged, never thrown into requests.
 */
export function createLastUsedTracker(
  pool: pg.Pool,
  log: DbLogger,
  intervalMs = FLUSH_INTERVAL_MS,
): { mark(keyId: string): void; flush(): Promise<void>; stop(): void } {
  let pending = new Set<string>();
  // Flushes are chained so a shutdown flush always runs after (and sees the requeued ids of) one
  // that is still in flight.
  let tail: Promise<void> = Promise.resolve();
  const flushOnce = async (): Promise<void> => {
    if (pending.size === 0) return;
    const ids = [...pending];
    pending = new Set();
    try {
      await touchKeys(pool, ids);
    } catch (err) {
      log.error({ err }, 'failed to flush api key last_used_at');
      for (const id of ids) pending.add(id);
    }
  };
  const flush = (): Promise<void> => {
    tail = tail.then(flushOnce);
    return tail;
  };
  const timer = setInterval(() => void flush(), intervalMs);
  timer.unref();
  return {
    mark: (keyId) => void pending.add(keyId),
    flush,
    stop: () => clearInterval(timer),
  };
}

export function createDatabase(
  pool: pg.Pool,
  log: DbLogger,
): AppDatabase & { usageWriter: UsageWriter; priceBook: PriceBook } {
  const tracker = createLastUsedTracker(pool, log);
  const usageWriter = createUsageWriter({
    sink: pgUsageSink(pool),
    log,
    maxRowsPerBatch: MAX_ROWS_PER_INSERT,
  });
  const priceBook = createPriceBook(() => loadPriceRows(pool), log);
  let closed = false;
  return {
    pool,
    keyStore: { findKeyByHash: (hash) => findKeyByHash(pool, hash) },
    touchKey: (id) => tracker.mark(id),
    usageWriter,
    priceBook,
    // Runs after app.close() has drained in-flight requests, so their rows are already queued.
    async close() {
      if (closed) return;
      closed = true;
      tracker.stop();
      priceBook.stop();
      await Promise.all([usageWriter.shutdown(), tracker.flush()]);
      await pool.end();
    },
  };
}

/**
 * Creates upcoming usage partitions. By default a try-lock makes only one replica do the work
 * (returns false if another holds it); CLIs pass `wait` to block until they have run it.
 */
export async function ensurePartitionsGuarded(
  pool: pg.Pool,
  monthsAhead: number,
  opts: { wait?: boolean } = {},
): Promise<boolean> {
  const client = await pool.connect();
  let locked = false;
  try {
    if (opts.wait) {
      await client.query('SELECT pg_advisory_lock($1)', [PARTITION_LOCK_ID]);
      locked = true;
    } else {
      const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
        PARTITION_LOCK_ID,
      ]);
      locked = res.rows[0]?.ok === true;
    }
    if (!locked) return false;
    await client.query('SELECT gk_ensure_usage_partitions($1)', [monthsAhead]);
    return true;
  } finally {
    if (locked)
      await client
        .query('SELECT pg_advisory_unlock($1)', [PARTITION_LOCK_ID])
        .catch(() => undefined);
    client.release();
  }
}

/** Re-runs partition creation daily so a long-lived replica never runs out of partitions. */
export function startPartitionJob(
  pool: pg.Pool,
  log: DbLogger,
  monthsAhead: number,
  intervalMs = DAY_MS,
): () => void {
  const timer = setInterval(() => {
    ensurePartitionsGuarded(pool, monthsAhead).catch((err: unknown) => {
      log.error({ err }, 'failed to ensure usage partitions');
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
