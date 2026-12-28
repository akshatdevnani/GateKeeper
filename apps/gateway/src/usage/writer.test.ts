import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ROWS_PER_INSERT, USAGE_COLUMNS } from './insert.ts';
import { createUsageWriter } from './writer.ts';
import type { UsageRow, UsageSink, UsageWriterOptions } from './writer.ts';

const row = (n: number): UsageRow => ({
  ts: new Date(0),
  row_uid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  request_id: `r${n}`,
  tenant_id: 't',
  key_id: 'k',
  provider: null,
  model: null,
  route: null,
  input_tokens: null,
  output_tokens: null,
  cached_input_tokens: null,
  usage_estimated: false,
  cost_micros: 0n,
  ttft_ms: null,
  latency_ms: 1,
  overhead_ms: null,
  status: 200,
  cache: null,
  fallback: false,
  attempts: 1,
  client_aborted: false,
  error_code: null,
});

const ids = (rows: readonly UsageRow[]): string[] => rows.map((r) => r.request_id);

function setup(overrides: Partial<UsageWriterOptions> = {}) {
  const calls: string[][] = [];
  const log = { warn: vi.fn(), error: vi.fn() };
  const sink: UsageSink = (rows) => {
    calls.push(ids(rows));
    return Promise.resolve();
  };
  const writer = createUsageWriter({ sink, log, ...overrides });
  return { writer, calls, log };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('usage writer', () => {
  it('flushes as soon as 100 rows are queued', async () => {
    const { writer, calls } = setup();
    for (let i = 0; i < 99; i++) writer.enqueue(row(i));
    expect(calls).toHaveLength(0);
    writer.enqueue(row(99));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(100);
    expect(writer.stats()).toMatchObject({ queued: 0, written: 100 });
  });

  it('flushes a partial batch on the timer', async () => {
    const { writer, calls } = setup();
    writer.enqueue(row(1));
    writer.enqueue(row(2));
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([['r1', 'r2']]);
  });

  it('retries with exponential backoff, keeping order and the rows', async () => {
    const calls: string[][] = [];
    let failures = 2;
    const { writer, log } = setup({
      sink: (rows) => {
        calls.push(ids(rows));
        return failures-- > 0 ? Promise.reject(new Error('db down')) : Promise.resolve();
      },
    });
    for (const n of [1, 2, 3]) writer.enqueue(row(n));
    await vi.advanceTimersByTimeAsync(1000); // attempt 1 fails, next at +1 s
    writer.enqueue(row(4));
    await vi.advanceTimersByTimeAsync(1000); // attempt 2 fails, next at +2 s
    await vi.advanceTimersByTimeAsync(1000); // still backing off
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000); // attempt 3 succeeds
    expect(calls).toEqual([
      ['r1', 'r2', 'r3'],
      ['r1', 'r2', 'r3', 'r4'],
      ['r1', 'r2', 'r3', 'r4'],
    ]);
    expect(writer.stats()).toEqual({ queued: 0, written: 4, dropped: 0, failedFlushes: 2 });
    expect(log.error).toHaveBeenCalledTimes(2);

    // Backoff resets after a success.
    failures = 1;
    writer.enqueue(row(5));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.slice(3)).toEqual([['r5'], ['r5']]);
  });

  it('drops the oldest rows when full, counts them, and warns at most once per 10 s', async () => {
    const written: string[] = [];
    let down = true;
    const { writer, log } = setup({
      maxQueue: 5,
      sink: (rows) => {
        if (down) return Promise.reject(new Error('down'));
        written.push(...ids(rows));
        return Promise.resolve();
      },
    });
    for (let i = 1; i <= 8; i++) writer.enqueue(row(i));
    expect(writer.stats()).toMatchObject({ queued: 5, dropped: 3 });
    writer.enqueue(row(9));
    expect(writer.stats().dropped).toBe(4);
    expect(log.warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    writer.enqueue(row(10));
    expect(log.warn).toHaveBeenCalledTimes(2);
    down = false;
    await writer.shutdown();
    expect(written).toEqual(['r6', 'r7', 'r8', 'r9', 'r10']);
  });

  it('shutdown waits for the in-flight flush, then drains rows that arrived meanwhile', async () => {
    const calls: string[][] = [];
    const release: Array<() => void> = [];
    const { writer, log } = setup({
      sink: (rows) => {
        calls.push(ids(rows));
        return new Promise<void>((resolve) => release.push(resolve));
      },
    });
    writer.enqueue(row(1));
    await vi.advanceTimersByTimeAsync(1000); // flush 1 now in flight
    writer.enqueue(row(2));
    let done = false;
    const shutdown = writer.shutdown().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    expect(calls).toEqual([['r1']]);
    release[0]?.();
    await vi.advanceTimersByTimeAsync(10);
    release[1]?.();
    await shutdown;
    expect(calls).toEqual([['r1'], ['r2']]);
    expect(writer.stats()).toMatchObject({ queued: 0, written: 2 });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('shutdown writes in batches of 100 and logs rows it could not write', async () => {
    const ok = setup();
    for (let i = 0; i < 250; i++) ok.writer.enqueue(row(i));
    await ok.writer.shutdown();
    expect(ok.calls.map((c) => c.length)).toEqual([100, 100, 50]);

    const failing = setup({ sink: () => Promise.reject(new Error('down')) });
    failing.writer.enqueue(row(1));
    await failing.writer.shutdown();
    expect(failing.log.error).toHaveBeenCalledWith({ unwritten: 1 }, expect.any(String));
  });

  it('enqueue never throws, even when logging fails or after shutdown', async () => {
    const { writer } = setup({
      maxQueue: 1,
      log: {
        warn: () => {
          throw new Error('logger broke');
        },
        error: () => undefined,
      },
    });
    expect(() => {
      writer.enqueue(row(1));
      writer.enqueue(row(2));
    }).not.toThrow();
    await writer.shutdown();
    expect(() => writer.enqueue(row(3))).not.toThrow();
  });

  it('keeps a full batch under the Postgres parameter limit', () => {
    expect(100 * USAGE_COLUMNS.length).toBeLessThanOrEqual(65_535);
    expect(() =>
      setup({ batchSize: MAX_ROWS_PER_INSERT + 1, maxRowsPerBatch: MAX_ROWS_PER_INSERT }),
    ).toThrow(RangeError);
  });
});
