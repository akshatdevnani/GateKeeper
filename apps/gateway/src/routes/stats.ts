/**
 * Stats and request-log API for the dashboard (ADR-045). Read-only SQL over `usage`:
 *  - /api/stats/* and /api/usage: admin token or dashboard session, any tenant.
 *  - /api/public/stats/*: no auth, forced to the demo tenant, cached 30 s in memory.
 *
 * Every value reaches SQL as a bind parameter (the only interpolated text is a fixed allow-listed
 * fragment). Ranges are capped at 92 days. Money is integer micro-dollars (bigint -> number; safe
 * below 2^53). `saved_micros` = what cache hits would have cost at the price in force at `ts`.
 * No prompts or completions are stored in `usage`, so none can be returned here.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { ApiError } from '../errors.ts';

export const MAX_RANGE_DAYS = 92;
export const DEFAULT_RANGE_DAYS = 7;
const DAY_MS = 86_400_000;
const PUBLIC_CACHE_TTL_MS = 30_000;
const PUBLIC_CACHE_MAX = 200;
const MAX_ID = '9223372036854775807';

export interface StatsRouteOptions {
  pool: Pick<pg.Pool, 'query'>;
  /** Absent = no admin access configured, so /api/stats/* and /api/usage answer 404. */
  guard: ((request: FastifyRequest) => void) | undefined;
  /** Tenant id of the demo key; undefined = no public stats. */
  resolveDemoTenant: (() => Promise<string | undefined>) | undefined;
  now?: (() => number) | undefined;
}

function bad(message: string, param: string): ApiError {
  return new ApiError(400, message, { code: 'invalid_request_body', param });
}

const isoLike = /^\d{4}-\d{2}-\d{2}/;

function parseDate(value: string, param: string): Date {
  const d = new Date(value);
  if (!isoLike.test(value) || Number.isNaN(d.getTime())) {
    throw bad(`${param} must be an ISO 8601 timestamp.`, param);
  }
  return d;
}

const rangeQuery = z.object({
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  tenant: z.uuid().optional(),
  bucket: z.enum(['hour', 'day']).default('day'),
});

interface Range {
  from: Date;
  to: Date;
}

export function resolveRange(
  q: { from?: string | undefined; to?: string | undefined },
  nowMs: number,
): Range {
  const to = q.to === undefined ? new Date(nowMs) : parseDate(q.to, 'to');
  const from =
    q.from === undefined
      ? new Date(to.getTime() - DEFAULT_RANGE_DAYS * DAY_MS)
      : parseDate(q.from, 'from');
  if (from.getTime() >= to.getTime()) throw bad('from must be before to.', 'from');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw bad(`The range may not exceed ${MAX_RANGE_DAYS} days.`, 'from');
  }
  return { from, to };
}

function parseQuery<S extends z.ZodType>(schema: S, query: unknown): z.output<S> {
  const r = schema.safeParse(query);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  const param = issue?.path.join('.') || 'query';
  throw bad(`${param}: ${issue?.message ?? 'invalid'}`, param);
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100;

// Cache hits are free and reflect cache latency, not the provider's: keep them out of per-model latency.
const PROVIDER_CALL = `NOT failed AND cache IS DISTINCT FROM 'hit' AND cache IS DISTINCT FROM 'semantic'`;

// One definition of "failed request" for every stat and the log filter. A stream that dies after
// the first byte is logged as HTTP 200 with an error_code; a client abort is not a failure.
const FAILED_SQL = (a: string): string =>
  `(${a}status >= 400 OR (${a}error_code IS NOT NULL AND ${a}error_code <> 'client_closed_request'))`;

// $1 from, $2 to, $3 tenant or NULL. `saved` is only computed for cache hits (LATERAL price lookup)
// and mirrors pricing/cost.ts: per-row charge rounded UP to whole micros, so sums are integers and
// every aggregation level (overview, buckets) agrees.
const BASE = `
  SELECT u.id, u.ts, u.tenant_id, u.provider, u.model, u.route, u.status, u.cache, u.fallback,
         u.cost_micros, u.latency_ms, u.overhead_ms, u.ttft_ms,
         ${FAILED_SQL('u.')} AS failed,
         CASE WHEN p.input_micros_per_mtok IS NULL THEN 0::bigint
              ELSE ceil((greatest(coalesce(u.input_tokens, 0) - coalesce(u.cached_input_tokens, 0), 0)::numeric
                           * p.input_micros_per_mtok
                         + coalesce(u.cached_input_tokens, 0)::numeric * p.cached_input_micros_per_mtok
                         + coalesce(u.output_tokens, 0)::numeric * p.output_micros_per_mtok) / 1000000)::bigint
         END AS saved
    FROM usage u
    LEFT JOIN LATERAL (
      SELECT mp.input_micros_per_mtok, mp.output_micros_per_mtok, mp.cached_input_micros_per_mtok
        FROM model_prices mp
       WHERE mp.provider = u.provider AND mp.model = u.model AND mp.effective_from <= u.ts
       ORDER BY mp.effective_from DESC
       LIMIT 1
    ) p ON u.cache IN ('hit', 'semantic')
   WHERE u.ts >= $1 AND u.ts < $2 AND ($3::uuid IS NULL OR u.tenant_id = $3)`;

type Row = Record<string, unknown>;

export function statsQueries(pool: Pick<pg.Pool, 'query'>) {
  const run = async (sql: string, params: unknown[]): Promise<Row[]> =>
    (await pool.query<Row>(sql, params)).rows;

  return {
    async overview(r: Range, tenant: string | null) {
      const [row = {}] = await run(
        `WITH base AS (${BASE})
         SELECT count(*)::int AS requests,
                count(*) FILTER (WHERE failed)::int AS errors,
                coalesce(sum(cost_micros), 0)::text AS spend_micros,
                coalesce(sum(saved), 0)::text AS saved_micros,
                count(*) FILTER (WHERE cache = 'hit')::int AS hit,
                count(*) FILTER (WHERE cache = 'semantic')::int AS semantic,
                count(*) FILTER (WHERE cache = 'miss')::int AS miss,
                count(*) FILTER (WHERE cache = 'bypass')::int AS bypass,
                count(*) FILTER (WHERE fallback)::int AS fallbacks,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY overhead_ms) AS overhead_p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) AS overhead_p95,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS latency_p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS latency_p95
           FROM base`,
        [r.from, r.to, tenant],
      );
      return {
        requests: num(row['requests']),
        errors: num(row['errors']),
        spend_micros: num(row['spend_micros']),
        saved_micros: num(row['saved_micros']),
        cache: {
          hit: num(row['hit']),
          semantic: num(row['semantic']),
          miss: num(row['miss']),
          bypass: num(row['bypass']),
        },
        overhead_ms: { p50: numOrNull(row['overhead_p50']), p95: numOrNull(row['overhead_p95']) },
        latency_ms: { p50: numOrNull(row['latency_p50']), p95: numOrNull(row['latency_p95']) },
        fallbacks: num(row['fallbacks']),
      };
    },

    async timeseries(r: Range, tenant: string | null, bucket: 'hour' | 'day') {
      const rows = await run(
        `WITH base AS (${BASE})
         SELECT date_trunc($4::text, b.ts, 'UTC') AS t, b.tenant_id, t.name AS tenant_name,
                count(*)::int AS requests,
                coalesce(sum(b.cost_micros), 0)::text AS spend_micros,
                coalesce(sum(b.saved), 0)::text AS saved_micros,
                count(*) FILTER (WHERE b.cache = 'hit')::int AS hit,
                count(*) FILTER (WHERE b.cache = 'semantic')::int AS semantic,
                count(*) FILTER (WHERE b.cache = 'miss')::int AS miss,
                count(*) FILTER (WHERE b.cache = 'bypass')::int AS bypass,
                count(*) FILTER (WHERE b.failed)::int AS errors,
                count(*) FILTER (WHERE b.fallback)::int AS fallbacks
           FROM base b JOIN tenants t ON t.id = b.tenant_id
          GROUP BY 1, 2, 3
          ORDER BY 1, 3`,
        [r.from, r.to, tenant, bucket],
      );
      return rows.map((row) => ({
        t: (row['t'] as Date).toISOString(),
        tenant_id: row['tenant_id'] as string,
        tenant_name: row['tenant_name'] as string,
        requests: num(row['requests']),
        spend_micros: num(row['spend_micros']),
        saved_micros: num(row['saved_micros']),
        hit: num(row['hit']),
        semantic: num(row['semantic']),
        miss: num(row['miss']),
        bypass: num(row['bypass']),
        errors: num(row['errors']),
        fallbacks: num(row['fallbacks']),
      }));
    },

    async models(r: Range, tenant: string | null) {
      const models = await run(
        `WITH base AS (${BASE})
         SELECT model, provider, count(*)::int AS requests,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ${PROVIDER_CALL}) AS p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ${PROVIDER_CALL}) AS p95_ms,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE ${PROVIDER_CALL}) AS ttft_p50_ms,
                coalesce(sum(cost_micros), 0)::text AS spend_micros
           FROM base
          WHERE model IS NOT NULL AND provider IS NOT NULL
          GROUP BY model, provider
          ORDER BY requests DESC, model`,
        [r.from, r.to, tenant],
      );
      const routes = await run(
        `WITH base AS (${BASE})
         SELECT route, model, count(*)::int AS requests
           FROM base
          WHERE route IS NOT NULL AND model IS NOT NULL
          GROUP BY route, model
          ORDER BY requests DESC, route, model`,
        [r.from, r.to, tenant],
      );
      return {
        models: models.map((m) => ({
          model: m['model'] as string,
          provider: m['provider'] as string,
          requests: num(m['requests']),
          p50_ms: numOrNull(m['p50_ms']),
          p95_ms: numOrNull(m['p95_ms']),
          ttft_p50_ms: numOrNull(m['ttft_p50_ms']),
          spend_micros: num(m['spend_micros']),
        })),
        routes: routes.map((m) => ({
          route: m['route'] as string,
          model: m['model'] as string,
          requests: num(m['requests']),
        })),
      };
    },

    async providers(r: Range, tenant: string | null) {
      const rows = await run(
        `WITH base AS (${BASE})
         SELECT provider, count(*)::int AS requests,
                count(*) FILTER (WHERE failed)::int AS errors,
                count(*) FILTER (WHERE fallback)::int AS fallbacks
           FROM base
          WHERE provider IS NOT NULL
          GROUP BY provider
          ORDER BY requests DESC, provider`,
        [r.from, r.to, tenant],
      );
      return {
        providers: rows.map((p) => {
          const requests = num(p['requests']);
          const errors = num(p['errors']);
          return {
            provider: p['provider'] as string,
            requests,
            errors,
            error_rate: requests === 0 ? 0 : Math.round((errors / requests) * 10_000) / 10_000,
            fallbacks: num(p['fallbacks']),
          };
        }),
      };
    },
  };
}

const usageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().max(60).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  tenant: z.uuid().optional(),
  status: z
    .string()
    .regex(/^(\d{3}|error|ok)$/, 'must be an HTTP status, "ok" or "error"')
    .optional(),
  cache: z.enum(['hit', 'semantic', 'miss', 'bypass']).optional(),
  provider: z.string().min(1).max(64).optional(),
});

const BEFORE = /^(\d{4}-\d{2}-\d{2}[^|]*)(?:\|(\d{1,19}))?$/;

export async function usagePage(
  pool: Pick<pg.Pool, 'query'>,
  query: unknown,
  nowMs: number,
): Promise<{ object: 'list'; data: Row[]; next_before: string | null }> {
  const q = parseQuery(usageQuery, query);
  const to = q.to === undefined ? new Date(nowMs + 60_000) : parseDate(q.to, 'to');
  // A lower bound keeps partition pruning effective; the default is the maximum stats range.
  const from =
    q.from === undefined
      ? new Date(to.getTime() - MAX_RANGE_DAYS * DAY_MS)
      : parseDate(q.from, 'from');
  if (from.getTime() >= to.getTime()) throw bad('from must be before to.', 'from');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS + 60_000) {
    throw bad(`The range may not exceed ${MAX_RANGE_DAYS} days.`, 'from');
  }
  let beforeTs: Date | null = null;
  let beforeId = MAX_ID;
  if (q.before !== undefined) {
    const m = BEFORE.exec(q.before);
    const d = m?.[1] === undefined ? undefined : new Date(m[1]);
    if (!m || !d || Number.isNaN(d.getTime())) throw bad('before is not a valid cursor.', 'before');
    beforeTs = d;
    if (m[2] !== undefined) beforeId = m[2];
  }
  let statusEq: number | null = null;
  let statusClass: 'ok' | 'error' | null = null;
  if (q.status === 'ok' || q.status === 'error') statusClass = q.status;
  else if (q.status !== undefined) statusEq = Number(q.status);

  const { rows } = await pool.query<Row>(
    `SELECT u.id::text AS id, u.ts, u.request_id, t.name AS tenant_name, k.prefix AS key_prefix,
            u.route, u.model, u.provider, u.status, u.cache, u.input_tokens, u.output_tokens,
            u.cost_micros::text AS cost_micros, u.ttft_ms, u.latency_ms, u.overhead_ms,
            u.fallback, u.attempts, u.client_aborted, u.error_code
       FROM usage u
       JOIN tenants t ON t.id = u.tenant_id
       JOIN api_keys k ON k.id = u.key_id
      WHERE u.ts >= $1 AND u.ts < $2
        AND ($3::uuid IS NULL OR u.tenant_id = $3)
        AND ($4::int IS NULL OR u.status = $4)
        AND ($5::text IS NULL OR ($5 = 'error' AND ${FAILED_SQL('u.')}) OR ($5 = 'ok' AND NOT ${FAILED_SQL('u.')}))
        AND ($6::text IS NULL OR u.cache = $6)
        AND ($7::text IS NULL OR u.provider = $7)
        AND ($8::timestamptz IS NULL OR (u.ts, u.id) < ($8::timestamptz, $9::bigint))
      ORDER BY u.ts DESC, u.id DESC
      LIMIT $10`,
    [
      from,
      to,
      q.tenant ?? null,
      statusEq,
      statusClass,
      q.cache ?? null,
      q.provider ?? null,
      beforeTs,
      beforeId,
      q.limit + 1,
    ],
  );
  const more = rows.length > q.limit;
  const page = more ? rows.slice(0, q.limit) : rows;
  const last = page.at(-1);
  return {
    object: 'list',
    data: page.map((r) => ({
      ts: (r['ts'] as Date).toISOString(),
      request_id: r['request_id'],
      tenant_name: r['tenant_name'],
      key_prefix: r['key_prefix'],
      route: r['route'],
      model: r['model'],
      provider: r['provider'],
      status: r['status'],
      cache: r['cache'],
      input_tokens: r['input_tokens'],
      output_tokens: r['output_tokens'],
      cost_micros: num(r['cost_micros']),
      ttft_ms: r['ttft_ms'],
      latency_ms: r['latency_ms'],
      overhead_ms: r['overhead_ms'],
      fallback: r['fallback'],
      attempts: r['attempts'],
      client_aborted: r['client_aborted'],
      error_code: r['error_code'],
    })),
    next_before:
      more && last ? `${(last['ts'] as Date).toISOString()}|${last['id'] as string}` : null,
  };
}

export function statsRoutes(app: FastifyInstance, opts: StatsRouteOptions): void {
  const queries = statsQueries(opts.pool);
  const now = opts.now ?? Date.now;

  type Endpoint = 'overview' | 'timeseries' | 'models';
  const run = (name: Endpoint | 'providers', request: FastifyRequest, tenant: string | null) => {
    const q = parseQuery(rangeQuery, request.query);
    const range = resolveRange(q, now());
    const scoped = tenant ?? q.tenant ?? null;
    switch (name) {
      case 'overview':
        return queries.overview(range, scoped);
      case 'timeseries':
        return queries.timeseries(range, scoped, q.bucket).then((data) => ({
          object: 'list' as const,
          data,
        }));
      case 'models':
        return queries.models(range, scoped);
      case 'providers':
        return queries.providers(range, scoped);
    }
  };

  const guard = opts.guard;
  if (guard) {
    void app.register((scope, _options, done) => {
      scope.addHook('onRequest', async (request, reply) => {
        void reply.header('cache-control', 'no-store');
        guard(request);
      });
      for (const name of ['overview', 'timeseries', 'models', 'providers'] as const) {
        scope.get(`/api/stats/${name}`, async (request) => run(name, request, null));
      }
      scope.get('/api/usage', async (request) => usagePage(opts.pool, request.query, now()));
      done();
    });
  }

  const demoTenant = opts.resolveDemoTenant;
  if (!demoTenant) return;
  const cache = new Map<string, { at: number; value: unknown }>();
  void app.register((scope, _options, done) => {
    for (const name of ['overview', 'timeseries', 'models'] as const) {
      scope.get(`/api/public/stats/${name}`, async (request, reply) => {
        void reply.header('cache-control', 'public, max-age=30');
        const key = `${name}?${request.url.split('?', 2)[1] ?? ''}`;
        const tenant = await demoTenant();
        if (!tenant) throw new ApiError(404, 'Not found.', { code: 'not_found' });
        const hit = cache.get(key);
        if (hit && now() - hit.at < PUBLIC_CACHE_TTL_MS) return hit.value;
        const value = await run(name, request, tenant);
        if (cache.size >= PUBLIC_CACHE_MAX) cache.clear();
        cache.set(key, { at: now(), value });
        return value;
      });
    }
    done();
  });
}
