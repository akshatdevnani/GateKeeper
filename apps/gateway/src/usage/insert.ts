import type pg from 'pg';
import type { UsageRow, UsageSink } from './writer.ts';

export const USAGE_COLUMNS = [
  'ts',
  'row_uid',
  'request_id',
  'tenant_id',
  'key_id',
  'provider',
  'model',
  'route',
  'input_tokens',
  'output_tokens',
  'cached_input_tokens',
  'usage_estimated',
  'cost_micros',
  'ttft_ms',
  'latency_ms',
  'overhead_ms',
  'status',
  'cache',
  'fallback',
  'attempts',
  'client_aborted',
  'error_code',
] as const satisfies readonly (keyof UsageRow)[];

const PG_MAX_PARAMS = 65_535;
export const MAX_ROWS_PER_INSERT = Math.floor(PG_MAX_PARAMS / USAGE_COLUMNS.length);

/**
 * One multi-row INSERT. `ON CONFLICT DO NOTHING` on (row_uid, ts) makes a retry after an
 * ambiguous failure (the insert committed but the connection died) harmless; two different
 * requests never share a row_uid, even if a caller reuses a request id.
 */
export async function insertUsageRows(
  pool: Pick<pg.Pool, 'query'>,
  rows: readonly UsageRow[],
): Promise<void> {
  if (rows.length === 0) return;
  if (rows.length > MAX_ROWS_PER_INSERT) {
    throw new RangeError(`Too many usage rows for one statement: ${rows.length}`);
  }
  const width = USAGE_COLUMNS.length;
  const values: unknown[] = [];
  const tuples = rows.map((row, r) => {
    for (const column of USAGE_COLUMNS) {
      const value = row[column];
      // pg would send a bigint through Number-ish paths in some versions; a decimal string is exact.
      values.push(typeof value === 'bigint' ? value.toString() : value);
    }
    return `(${USAGE_COLUMNS.map((_, c) => `$${r * width + c + 1}`).join(', ')})`;
  });
  await pool.query(
    `INSERT INTO usage (${USAGE_COLUMNS.join(', ')}) VALUES ${tuples.join(', ')}
     ON CONFLICT DO NOTHING`,
    values,
  );
}

export function pgUsageSink(pool: Pick<pg.Pool, 'query'>): UsageSink {
  return (rows) => insertUsageRows(pool, rows);
}
