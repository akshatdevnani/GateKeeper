import { useCallback, useEffect, useRef, useState } from 'react';
import { getUsage, listTenants } from '../api/client.ts';
import type { UsageFilters, UsageRow } from '../api/types.ts';
import { useAsync } from '../hooks/useAsync.ts';
import { formatInt, formatMs, formatTime } from '../lib/format.ts';
import { formatMicros } from '../lib/money.ts';

const STATUSES = ['', '200', '400', '401', '429', '502', '503'];
export const PROVIDER_DEBOUNCE_MS = 300;
const CACHES = ['', 'hit', 'semantic', 'miss', 'bypass'];

export function RequestsPage() {
  const tenants = useAsync(() => listTenants(), []);
  const [filters, setFilters] = useState<UsageFilters>({});
  const [providerText, setProviderText] = useState('');
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every filter change; responses from an older generation are dropped.
  const generation = useRef(0);

  const load = useCallback(async (f: UsageFilters, gen: number, before?: string) => {
    setLoading(true);
    setError(null);
    try {
      const page = await getUsage(f, before);
      if (gen !== generation.current) return;
      setRows((prev) => (before ? [...prev, ...page.rows] : page.rows));
      setNext(page.next);
    } catch (err) {
      if (gen !== generation.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      if (gen === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    generation.current += 1;
    setNext(null);
    void load(filters, generation.current);
  }, [filters, load]);

  useEffect(() => {
    const id = setTimeout(() => {
      setFilters((f) => {
        if ((f.provider ?? '') === providerText) return f;
        const copy = { ...f };
        if (providerText) copy.provider = providerText;
        else delete copy.provider;
        return copy;
      });
    }, PROVIDER_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [providerText]);
  const set = (key: keyof UsageFilters, value: string) =>
    setFilters((f) => {
      const copy = { ...f };
      if (value) copy[key] = value;
      else delete copy[key];
      return copy;
    });

  return (
    <div className="page">
      <div className="page-head">
        <h1>Requests</h1>
        <div className="row">
          <label>
            Tenant
            <select value={filters.tenant ?? ''} onChange={(e) => set('tenant', e.target.value)}>
              <option value="">All</option>
              {(tenants.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Status
            <select value={filters.status ?? ''} onChange={(e) => set('status', e.target.value)}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s || 'All'}
                </option>
              ))}
            </select>
          </label>
          <label>
            Cache
            <select value={filters.cache ?? ''} onChange={(e) => set('cache', e.target.value)}>
              {CACHES.map((s) => (
                <option key={s} value={s}>
                  {s || 'All'}
                </option>
              ))}
            </select>
          </label>
          <label>
            Provider
            <input
              value={providerText}
              onChange={(e) => setProviderText(e.target.value.trim())}
              placeholder="e.g. groq"
            />
          </label>
        </div>
      </div>

      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}

      <div className="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Tenant</th>
              <th>Route → model</th>
              <th>Status</th>
              <th>Cache</th>
              <th className="num">Tokens</th>
              <th className="num">Cost</th>
              <th className="num">TTFT</th>
              <th className="num">Latency</th>
              <th className="num">Overhead</th>
              <th>Flags</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.request_id}>
                <td title={r.request_id}>{formatTime(r.ts)}</td>
                <td>
                  {r.tenant_name}
                  {r.key_prefix ? <span className="muted"> {r.key_prefix}…</span> : null}
                </td>
                <td>
                  <code>{r.route ?? '—'}</code> → <code>{r.model}</code>
                </td>
                <td>
                  <span
                    className={`pill ${r.status < 300 ? 'ok' : r.status === 429 ? 'warn' : 'bad'}`}
                  >
                    {r.status}
                  </span>
                  {r.error_code ? <span className="muted small"> {r.error_code}</span> : null}
                </td>
                <td>{r.cache}</td>
                <td className="num">
                  {formatInt(r.input_tokens)} / {formatInt(r.output_tokens)}
                </td>
                <td className="num">{formatMicros(r.cost_micros)}</td>
                <td className="num">{formatMs(r.ttft_ms)}</td>
                <td className="num">{formatMs(r.latency_ms)}</td>
                <td className="num">{formatMs(r.overhead_ms)}</td>
                <td>
                  {r.fallback ? <span className="pill warn">fallback</span> : null}
                  {r.client_aborted ? <span className="pill">aborted</span> : null}
                  {r.attempts > 1 ? <span className="muted small"> ×{r.attempts}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && !loading ? <p className="muted pad">No requests match.</p> : null}
      </div>

      {next ? (
        <button
          type="button"
          className="btn"
          disabled={loading}
          onClick={() => void load(filters, generation.current, next)}
        >
          {loading ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </div>
  );
}
