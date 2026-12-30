import type { TimeseriesRow } from '../api/types.ts';

export interface SpendPoint {
  t: string;
  [seriesKey: string]: number | string;
}

export interface SpendSeries {
  key: string;
  label: string;
}

/** Namespaced so a tenant id can never collide with the `t` timestamp column. */
export const seriesKey = (tenantId: string): string => `s_${tenantId}`;

/** Pivots rows to one point per bucket with a micro-dollar column per tenant id (integer sums). */
export function pivotSpend(rows: readonly TimeseriesRow[]): {
  data: SpendPoint[];
  series: SpendSeries[];
} {
  const labels = new Map<string, string>();
  const byTime = new Map<string, SpendPoint>();
  for (const r of rows) {
    const key = seriesKey(r.tenant_id);
    labels.set(key, r.tenant_name);
    const point = byTime.get(r.t) ?? { t: r.t };
    point[key] = ((point[key] as number | undefined) ?? 0) + r.spend_micros;
    byTime.set(r.t, point);
  }
  const series = [...labels].map(([key, label]) => ({ key, label }));
  series.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  const data = [...byTime.values()].sort((a, b) => a.t.localeCompare(b.t));
  return { data, series };
}
export interface MixPoint {
  t: string;
  hit: number;
  semantic: number;
  miss: number;
  bypass: number;
  errors: number;
  fallbacks: number;
}

export function aggregateByTime(rows: readonly TimeseriesRow[]): MixPoint[] {
  const byTime = new Map<string, MixPoint>();
  for (const r of rows) {
    const p = byTime.get(r.t) ?? {
      t: r.t,
      hit: 0,
      semantic: 0,
      miss: 0,
      bypass: 0,
      errors: 0,
      fallbacks: 0,
    };
    p.hit += r.hit;
    p.semantic += r.semantic;
    p.miss += r.miss;
    p.bypass += r.bypass;
    p.errors += r.errors;
    p.fallbacks += r.fallbacks;
    byTime.set(r.t, p);
  }
  return [...byTime.values()].sort((a, b) => a.t.localeCompare(b.t));
}

export function cacheHitRate(cache: {
  hit: number;
  semantic: number;
  miss: number;
  bypass: number;
}): number {
  const total = cache.hit + cache.semantic + cache.miss + cache.bypass;
  return total === 0 ? 0 : (cache.hit + cache.semantic) / total;
}

export type RangeKey = '24h' | '7d' | '30d';

export const RANGES: Record<RangeKey, { label: string; ms: number; bucket: 'hour' | 'day' }> = {
  '24h': { label: 'Last 24 h', ms: 24 * 3600_000, bucket: 'hour' },
  '7d': { label: 'Last 7 days', ms: 7 * 24 * 3600_000, bucket: 'day' },
  '30d': { label: 'Last 30 days', ms: 30 * 24 * 3600_000, bucket: 'day' },
};

export function rangeQuery(key: RangeKey, now = Date.now()) {
  const r = RANGES[key];
  return {
    from: new Date(now - r.ms).toISOString(),
    to: new Date(now).toISOString(),
    bucket: r.bucket,
  };
}
