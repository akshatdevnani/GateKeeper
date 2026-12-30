import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  getModelStats,
  getOverview,
  getProviderStats,
  getTimeseries,
  listTenants,
} from '../api/client.ts';
import type { Scope } from '../api/client.ts';
import type { Overview } from '../api/types.ts';
import { useAuth } from '../hooks/auth.tsx';
import { useAsync } from '../hooks/useAsync.ts';
import { formatInt, formatMs, formatPct } from '../lib/format.ts';
import { formatMicros, microsToDollars } from '../lib/money.ts';
import { RANGES, aggregateByTime, cacheHitRate, pivotSpend, rangeQuery } from '../lib/stats.ts';
import type { RangeKey } from '../lib/stats.ts';

const COLORS = ['#4f7cff', '#22a699', '#e0a030', '#c25bd8', '#e0605a', '#6b7a99'];

export function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className="kpi-value">{value}</span>
      {hint ? <span className="kpi-hint">{hint}</span> : null}
    </div>
  );
}

export function KpiGrid({ o }: { o: Overview }) {
  return (
    <div className="kpis">
      <Kpi label="Requests" value={formatInt(o.requests)} hint={`${formatInt(o.errors)} errors`} />
      <Kpi label="Spend" value={formatMicros(o.spend_micros)} />
      <Kpi label="Saved by cache" value={formatMicros(o.saved_micros)} />
      <Kpi
        label="Cache hit rate"
        value={formatPct(cacheHitRate(o.cache))}
        hint={`${formatInt(o.cache.hit)} exact · ${formatInt(o.cache.semantic)} semantic`}
      />
      <Kpi
        label="Gateway overhead"
        value={formatMs(o.overhead_ms.p50)}
        hint={`p95 ${formatMs(o.overhead_ms.p95)}`}
      />
      <Kpi
        label="Latency p50"
        value={formatMs(o.latency_ms.p50)}
        hint={`p95 ${formatMs(o.latency_ms.p95)}`}
      />
      <Kpi label="Fallbacks" value={formatInt(o.fallbacks)} />
    </div>
  );
}

function ChartCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card chart">
      <h3>{title}</h3>
      <div className="chart-body">{children}</div>
    </section>
  );
}

const tickTime = (hourly: boolean) => (t: string) =>
  hourly
    ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });

export function OverviewPage() {
  const { auth } = useAuth();
  const scope: Scope = auth.status === 'user' ? 'admin' : 'public';
  const [rangeKey, setRangeKey] = useState<RangeKey>('7d');
  const [tenant, setTenant] = useState('');
  const query = useMemo(
    () => ({ ...rangeQuery(rangeKey), ...(tenant && scope === 'admin' ? { tenant } : {}) }),
    // The window is re-anchored whenever the controls or scope change.
    [rangeKey, tenant, scope],
  );
  const hourly = RANGES[rangeKey].bucket === 'hour';

  const ready = auth.status !== 'loading';
  const overview = useAsync(
    () => (ready ? getOverview(scope, query) : Promise.resolve(null)),
    [scope, query, ready],
  );
  const series = useAsync(
    () => (ready ? getTimeseries(scope, query) : Promise.resolve([])),
    [scope, query, ready],
  );
  const models = useAsync(
    () => (ready ? getModelStats(scope, query) : Promise.resolve({ models: [], routes: [] })),
    [scope, query, ready],
  );
  const providers = useAsync(
    () => (scope === 'admin' ? getProviderStats(query) : Promise.resolve([])),
    [scope, query],
  );
  const tenants = useAsync(
    () => (scope === 'admin' ? listTenants() : Promise.resolve([])),
    [scope],
  );

  const spend = useMemo(() => pivotSpend(series.data ?? []), [series.data]);
  const mix = useMemo(() => aggregateByTime(series.data ?? []), [series.data]);
  const spendData = spend.data.map((p) => {
    const out: Record<string, number | string> = { t: p.t };
    for (const s of spend.series) out[s.key] = microsToDollars(Number(p[s.key] ?? 0));
    return out;
  });
  const modelRows = models.data?.models ?? [];

  const error = overview.error ?? series.error ?? models.error;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Overview</h1>
        <div className="row">
          {scope === 'public' ? <span className="pill">Public demo tenant</span> : null}
          <label>
            Range
            <select value={rangeKey} onChange={(e) => setRangeKey(e.target.value as RangeKey)}>
              {Object.entries(RANGES).map(([k, r]) => (
                <option key={k} value={k}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          {scope === 'admin' ? (
            <label>
              Tenant
              <select value={tenant} onChange={(e) => setTenant(e.target.value)}>
                <option value="">All tenants</option>
                {(tenants.data ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      </div>

      {error ? (
        <p className="error-text" role="alert">
          Could not load stats: {error.message}
        </p>
      ) : null}
      {overview.data ? <KpiGrid o={overview.data} /> : <p className="muted">Loading…</p>}

      <div className="charts">
        <ChartCard title={`Spend per tenant per ${hourly ? 'hour' : 'day'} (USD)`}>
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={spendData}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="t" tickFormatter={tickTime(hourly)} stroke="var(--muted)" />
              <YAxis stroke="var(--muted)" />
              <Tooltip />
              <Legend />
              {spend.series.map((s, i) => (
                <Bar
                  key={s.key}
                  dataKey={s.key}
                  name={s.label}
                  stackId="spend"
                  fill={COLORS[i % COLORS.length] ?? '#4f7cff'}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>

        <ChartCard title="Latency per model (ms)">
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={modelRows}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="model" stroke="var(--muted)" />
              <YAxis stroke="var(--muted)" />
              <Tooltip />
              <Legend />
              <Bar dataKey="p50_ms" name="p50" fill={COLORS[0] ?? '#4f7cff'} />
              <Bar dataKey="p95_ms" name="p95" fill={COLORS[2] ?? '#e0a030'} />
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>

        <ChartCard title="Cache mix over time (requests)">
          <ResponsiveContainer width="100%" height={240}>
            <AreaChart data={mix}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="t" tickFormatter={tickTime(hourly)} stroke="var(--muted)" />
              <YAxis stroke="var(--muted)" />
              <Tooltip />
              <Legend />
              <Area dataKey="hit" name="exact hit" stackId="c" stroke="#22a699" fill="#22a699" />
              <Area
                dataKey="semantic"
                name="semantic hit"
                stackId="c"
                stroke="#4f7cff"
                fill="#4f7cff"
              />
              <Area dataKey="miss" stackId="c" stroke="#6b7a99" fill="#6b7a99" />
              <Area dataKey="bypass" stackId="c" stroke="#e0a030" fill="#e0a030" />
            </AreaChart>
          </ResponsiveContainer>
        </ChartCard>

        {scope === 'admin' ? (
          <ChartCard title="Errors per provider">
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={providers.data ?? []}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                <XAxis dataKey="provider" stroke="var(--muted)" />
                <YAxis stroke="var(--muted)" />
                <Tooltip />
                <Bar dataKey="errors" fill="#e0605a" />
              </BarChart>
            </ResponsiveContainer>
          </ChartCard>
        ) : null}

        <ChartCard title="Fallbacks over time">
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={mix}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="t" tickFormatter={tickTime(hourly)} stroke="var(--muted)" />
              <YAxis allowDecimals={false} stroke="var(--muted)" />
              <Tooltip />
              <Line dataKey="fallbacks" stroke="#c25bd8" dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>
      </div>

      <section className="card">
        <h3>Route → served model</h3>
        {(models.data?.routes ?? []).length === 0 ? (
          <p className="muted small">No routed requests in this range.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Requested</th>
                  <th>Served by</th>
                  <th className="num">Requests</th>
                </tr>
              </thead>
              <tbody>
                {(models.data?.routes ?? []).map((r) => (
                  <tr key={`${r.route}|${r.model}`}>
                    <td>
                      <code>{r.route}</code>
                    </td>
                    <td>
                      <code>{r.model}</code>
                    </td>
                    <td className="num">{formatInt(r.requests)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
