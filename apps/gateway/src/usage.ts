import type { FastifyBaseLogger } from 'fastify';
import { computeCostMicros } from './pricing/cost.ts';
import type { PriceBook } from './pricing/prices.ts';
import type { UsageRow, UsageWriter } from './usage/writer.ts';

export type ChatOutcome = 'ok' | 'upstream_error' | 'client_aborted' | 'timeout' | 'rejected';

export type CacheStatus = 'hit' | 'semantic' | 'miss' | 'bypass';

export interface UsageRecord {
  /** Fixed once, when the request starts (after auth). */
  ts: Date;
  /** Server-generated idempotency key for the row (see migration 0003). */
  row_uid: string;
  request_id: string;
  tenant_id: string;
  key_id: string;
  provider: string | null;
  model: string | null;
  upstream_model: string | null;
  /** The model id the client asked for, whether or not it resolved. */
  route: string | null;
  stream: boolean | null;
  status: ChatOutcome;
  http_status: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  usage_estimated: boolean;
  ttft_ms: number | null;
  latency_ms: number;
  /** Time actually spent waiting on the upstream; null when no upstream call was made. */
  upstream_ms: number | null;
  /** Time spent waiting for the client to drain; null when no upstream call was made. */
  downstream_wait_ms: number | null;
  overhead_ms: number;
  client_aborted: boolean;
  error_code: string | null;
  /** Upstream calls made across all retries and candidates (0 when none was made). */
  attempts: number;
  /** True when the response came from a candidate other than the first. */
  fallback: boolean;
  /** Cache outcome; null when the request never reached the cache stage (or is not cacheable). */
  cache: CacheStatus | null;
}

export interface UsageDeps {
  log: FastifyBaseLogger;
  writer?: Pick<UsageWriter, 'enqueue'> | undefined;
  prices?: Pick<PriceBook, 'lookup'> | undefined;
  /** Log message for the per-request record; defaults to `chat completed`. */
  message?: string | undefined;
}

const MAX_INT4 = 2_147_483_647;
const MAX_ROUTE_LENGTH = 256;

function toInt(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.min(Math.max(Math.round(value), 0), MAX_INT4);
}

// The route is client-supplied; control characters (a NUL byte makes Postgres reject the whole
// batch) and unbounded length must not reach the table.
function cleanRoute(route: string | null): string | null {
  if (route === null) return null;
  // eslint-disable-next-line no-control-regex
  return route.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_ROUTE_LENGTH);
}

const PG_MAX_BIGINT = 2n ** 63n - 1n;

function costOf(deps: UsageDeps, record: UsageRecord): bigint {
  // A cache hit costs nothing; the row keeps the original tokens so "$ saved" can be priced later.
  if (record.cache === 'hit' || record.cache === 'semantic') return 0n;
  if (!record.provider || !record.upstream_model) return 0n;
  if (record.input_tokens === null && record.output_tokens === null) return 0n;
  const price = deps.prices?.lookup(record.provider, record.upstream_model, record.ts);
  if (!price) {
    deps.log.warn(
      { provider: record.provider, upstream_model: record.upstream_model },
      'no price for model; recording cost 0',
    );
    return 0n;
  }
  const cost = computeCostMicros(price, {
    inputTokens: record.input_tokens,
    cachedInputTokens: record.cached_input_tokens,
    outputTokens: record.output_tokens,
  });
  if (cost > PG_MAX_BIGINT) {
    // Never record 0 for a non-zero cost; saturate at what the column can hold.
    deps.log.warn(
      { provider: record.provider, upstream_model: record.upstream_model, cost_micros: `${cost}` },
      'cost exceeds the bigint range; clamping',
    );
    return PG_MAX_BIGINT;
  }
  return cost;
}

/**
 * One record per authenticated request: a log line plus a usage row queued for the batched
 * writer. Never throws and never awaits, so accounting cannot fail or slow a request.
 * Returns the cost it computed (the same value the row carries), so the caller can reconcile a
 * budget reservation against it. Never put prompts, completions or keys in a record.
 */
export function recordUsage(deps: UsageDeps, record: UsageRecord): bigint {
  let cost = 0n;
  try {
    cost = costOf(deps, record);
  } catch (err) {
    deps.log.error({ err }, 'failed to compute request cost; recording cost 0');
  }
  const { ts, row_uid, request_id, route, ...logFields } = record;
  // Decimal string: JSON has no bigint, and a Number would lose digits above 2^53.
  deps.log.info({ ...logFields, cost_micros: cost.toString() }, deps.message ?? 'chat completed');
  if (!deps.writer) return cost;
  const row: UsageRow = {
    ts,
    row_uid,
    request_id,
    tenant_id: record.tenant_id,
    key_id: record.key_id,
    provider: record.provider,
    model: record.upstream_model,
    route: cleanRoute(route),
    input_tokens: toInt(record.input_tokens),
    output_tokens: toInt(record.output_tokens),
    cached_input_tokens: toInt(record.cached_input_tokens),
    usage_estimated: record.usage_estimated,
    cost_micros: cost,
    ttft_ms: toInt(record.ttft_ms),
    latency_ms: toInt(record.latency_ms) ?? 0,
    overhead_ms: toInt(record.overhead_ms),
    status: record.http_status,
    cache: record.cache,
    fallback: record.fallback,
    attempts: record.attempts,
    client_aborted: record.client_aborted,
    error_code: record.error_code,
  };
  deps.writer.enqueue(row);
  return cost;
}
