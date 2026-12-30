import { useEffect, useState } from 'react';
import { getProviderHealth, getReadyz } from '../api/client.ts';
import type { HealthSnapshot, Readyz } from '../api/types.ts';
import { formatMs } from '../lib/format.ts';

const POLL_MS = 5000;

const STATE_CLASS = { closed: 'ok', half_open: 'warn', open: 'bad' } as const;
const STATE_LABEL = { closed: 'healthy', half_open: 'probing', open: 'circuit open' } as const;

export function HealthPage({ pollMs = POLL_MS }: { pollMs?: number }) {
  const [ready, setReady] = useState<Readyz | null>(null);
  const [readyError, setReadyError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<HealthSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [updated, setUpdated] = useState<Date | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const [r, s] = await Promise.allSettled([getReadyz(), getProviderHealth()]);
      if (cancelled) return;
      if (r.status === 'fulfilled') {
        setReady(r.value);
        setReadyError(null);
      } else {
        setReady(null);
        setReadyError(r.reason instanceof Error ? r.reason.message : 'unreachable');
      }
      if (s.status === 'fulfilled') {
        setSnapshot(s.value);
        setSnapshotError(null);
      } else {
        setSnapshotError(s.reason instanceof Error ? s.reason.message : 'unreachable');
      }
      setUpdated(new Date());
    };
    void poll();
    const id = setInterval(() => void poll(), pollMs);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [pollMs]);

  return (
    <div className="page">
      <h1>Health</h1>
      <p className="muted small">
        Polled every {pollMs / 1000}s
        {updated ? ` · last update ${updated.toLocaleTimeString()}` : ''}. Breaker state is per
        gateway replica{snapshot ? ` (this one: ${snapshot.replica})` : ''}.
      </p>

      <section className="card">
        <h3>Gateway</h3>
        {readyError ? (
          <p className="error-text" role="alert">
            Unreachable: {readyError}
          </p>
        ) : ready ? (
          <>
            <p>
              <span
                className={`light ${ready.status === 'ready' ? 'ok' : 'bad'}`}
                aria-hidden="true"
              />
              {ready.status}
              {ready.redis ? <span className="muted"> · redis {ready.redis}</span> : null}
            </p>
            <ul className="plain">
              {Object.entries(ready.checks ?? {}).map(([name, v]) => (
                <li key={name}>
                  <span className={`light ${v === 'ok' ? 'ok' : 'bad'}`} aria-hidden="true" />
                  {name}: {v}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted">Loading…</p>
        )}
      </section>

      <section className="card">
        <h3>Providers</h3>
        {snapshotError ? (
          <p className="error-text" role="alert">
            {snapshotError}
          </p>
        ) : null}
        <div className="providers">
          {(snapshot?.providers ?? []).map((p) => (
            <div key={p.id} className="provider" data-state={p.state}>
              <span className={`light ${STATE_CLASS[p.state]}`} aria-hidden="true" />
              <strong>{p.id}</strong>
              <span className={`pill ${STATE_CLASS[p.state]}`}>{STATE_LABEL[p.state]}</span>
              <span className="muted small">
                {p.recentFailures} recent failures
                {p.reopensInMs !== undefined ? ` · retries in ${formatMs(p.reopensInMs)}` : ''}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="card">
        <h3>Time to first byte (EWMA)</h3>
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th className="num">TTFB</th>
            </tr>
          </thead>
          <tbody>
            {(snapshot?.models ?? []).map((m) => (
              <tr key={m.id}>
                <td>
                  <code>{m.id}</code>
                </td>
                <td className="num">{formatMs(m.ttfbEwmaMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
