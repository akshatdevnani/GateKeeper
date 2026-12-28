/**
 * Batched, non-blocking usage writer (ADR-014).
 *
 * `enqueue` only pushes to a bounded in-memory queue and never awaits I/O or throws, so the
 * request path is never slowed or failed by the database. Rows are flushed when a batch is full
 * or every second, one flush at a time. A failed insert keeps the rows (back at the front) and
 * retries with exponential backoff. When the queue is full the OLDEST rows are dropped and
 * counted: losing the oldest data is better than refusing new requests or growing without bound.
 */

export interface UsageRow {
  /** Request start time; with `row_uid` it is the idempotency key. */
  ts: Date;
  /** Server-generated once per request; makes retried inserts idempotent without trusting `request_id`. */
  row_uid: string;
  request_id: string;
  tenant_id: string;
  key_id: string;
  provider: string | null;
  model: string | null;
  route: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  usage_estimated: boolean;
  /** Micro-dollars; bigint so values above 2^53 stay exact. */
  cost_micros: bigint;
  ttft_ms: number | null;
  latency_ms: number;
  overhead_ms: number | null;
  status: number;
  cache: 'hit' | 'semantic' | 'miss' | 'bypass' | null;
  fallback: boolean;
  attempts: number;
  client_aborted: boolean;
  error_code: string | null;
}

export type UsageSink = (rows: readonly UsageRow[]) => Promise<void>;

export interface UsageWriterLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface UsageWriterStats {
  /** Rows not yet written, including a batch that is being inserted right now. */
  queued: number;
  written: number;
  dropped: number;
  failedFlushes: number;
}

export interface UsageWriterOptions {
  sink: UsageSink;
  log: UsageWriterLogger;
  maxQueue?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Postgres allows 65,535 parameters per statement; the sink states how many rows fit. */
  maxRowsPerBatch?: number;
}

export interface UsageWriter {
  enqueue(row: UsageRow): void;
  /** One drain now, ignoring any backoff; serialised behind a flush that is in flight. */
  flush(): Promise<void>;
  /** Stops the timer, waits for the in-flight flush, then makes one final attempt at everything. */
  shutdown(): Promise<void>;
  stats(): UsageWriterStats;
}

const DROP_WARN_INTERVAL_MS = 10_000;

export function createUsageWriter(opts: UsageWriterOptions): UsageWriter {
  const maxQueue = opts.maxQueue ?? 10_000;
  const batchSize = opts.batchSize ?? 100;
  const flushIntervalMs = opts.flushIntervalMs ?? 1000;
  const backoffBaseMs = opts.backoffBaseMs ?? 1000;
  const backoffMaxMs = opts.backoffMaxMs ?? 30_000;
  const { sink, log } = opts;
  if (opts.maxRowsPerBatch !== undefined && batchSize > opts.maxRowsPerBatch) {
    throw new RangeError(
      `batchSize ${batchSize} exceeds ${opts.maxRowsPerBatch} rows per statement (Postgres 65,535 parameter limit)`,
    );
  }

  let queue: UsageRow[] = [];
  let inFlightCount = 0;
  let inFlight: Promise<boolean> | undefined;
  let written = 0;
  let dropped = 0;
  let failedFlushes = 0;
  let consecutiveFailures = 0;
  let nextAttemptAt = 0;
  let lastDropWarnAt = -Infinity;
  let stopped = false;
  let closed = false;

  const noteDropped = (count: number): void => {
    dropped += count;
    const now = Date.now();
    if (now - lastDropWarnAt >= DROP_WARN_INTERVAL_MS) {
      lastDropWarnAt = now;
      log.warn(
        { dropped_total: dropped, max_queue: maxQueue },
        'usage queue full, dropped oldest rows',
      );
    }
  };

  const capQueue = (): void => {
    const over = queue.length - maxQueue;
    if (over > 0) {
      queue.splice(0, over);
      noteDropped(over);
    }
  };

  /** Writes batches until the queue is empty or one fails. Returns true when it emptied the queue. */
  const drain = async (final: boolean): Promise<boolean> => {
    while (queue.length > 0) {
      const batch = queue.splice(0, batchSize);
      inFlightCount = batch.length;
      try {
        await sink(batch);
        written += batch.length;
        consecutiveFailures = 0;
        nextAttemptAt = 0;
      } catch (err) {
        queue.unshift(...batch);
        failedFlushes++;
        consecutiveFailures++;
        if (!final) {
          const delay = Math.min(backoffBaseMs * 2 ** (consecutiveFailures - 1), backoffMaxMs);
          nextAttemptAt = Date.now() + delay;
          log.error(
            { err, queued: queue.length, retry_in_ms: delay },
            'failed to write usage rows',
          );
        }
        capQueue();
        return false;
      } finally {
        inFlightCount = 0;
      }
    }
    return true;
  };

  const run = (final: boolean): Promise<boolean> => {
    const current = drain(final).finally(() => {
      if (inFlight === current) inFlight = undefined;
    });
    inFlight = current;
    return current;
  };

  const kick = (): void => {
    if (stopped || inFlight || queue.length === 0 || Date.now() < nextAttemptAt) return;
    void run(false);
  };

  const timer = setInterval(kick, flushIntervalMs);
  timer.unref();

  return {
    enqueue(row) {
      try {
        if (closed) {
          dropped++;
          return;
        }
        queue.push(row);
        capQueue();
        if (queue.length >= batchSize) kick();
      } catch {
        // Never let accounting break a request.
      }
    },
    async flush() {
      while (inFlight) await inFlight;
      await run(false);
    },
    async shutdown() {
      stopped = true;
      clearInterval(timer);
      while (inFlight) await inFlight;
      await run(true);
      closed = true;
      if (queue.length > 0) {
        log.error({ unwritten: queue.length }, 'usage rows could not be written at shutdown');
        queue = [];
      }
    },
    stats: () => ({ queued: queue.length + inFlightCount, written, dropped, failedFlushes }),
  };
}
