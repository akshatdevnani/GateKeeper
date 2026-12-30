import { useState } from 'react';
import {
  createKey,
  createTenant,
  getTimeseries,
  listKeys,
  listTenants,
  patchTenant,
  revokeKey,
} from '../api/client.ts';
import type { TenantPatchInput } from '../api/client.ts';
import type { CreatedKey, Plan, Tenant } from '../api/types.ts';
import { useAsync } from '../hooks/useAsync.ts';
import { formatTime } from '../lib/format.ts';
import { dollarsToMicros, formatMicros, microsToDollarsInput, sumMicros } from '../lib/money.ts';

const PLANS: Plan[] = ['free', 'pro', 'demo', 'internal'];

function monthStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Request failed';
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn small"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => setCopied(true));
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function Keys({ tenant }: { tenant: Tenant }) {
  const keys = useAsync(() => listKeys(tenant.id), [tenant.id]);
  const [created, setCreated] = useState<CreatedKey | null>(null);
  const [name, setName] = useState('');
  const [rpm, setRpm] = useState('60');
  const [burst, setBurst] = useState('20');
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setError(null);
    try {
      const body = {
        rpm: Number(rpm),
        burst: Number(burst),
        ...(name.trim() ? { name: name.trim() } : {}),
      };
      setCreated(await createKey(tenant.id, body));
      setName('');
      keys.reload();
    } catch (err) {
      setError(errMessage(err));
    }
  };

  const revoke = async (id: string) => {
    setError(null);
    try {
      await revokeKey(id);
      keys.reload();
    } catch (err) {
      setError(errMessage(err));
    }
  };

  return (
    <div className="keys">
      <h4>Keys</h4>
      {created ? (
        <div className="notice" role="status">
          <p>
            New key (shown once, copy it now): <code>{created.key}</code>{' '}
            <CopyButton value={created.key} />
          </p>
          <button type="button" className="link" onClick={() => setCreated(null)}>
            Dismiss
          </button>
        </div>
      ) : null}
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      <table>
        <thead>
          <tr>
            <th>Prefix</th>
            <th>Name</th>
            <th className="num">RPM</th>
            <th>Last used</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(keys.data ?? []).map((k) => (
            <tr key={k.id}>
              <td>
                <code>{k.prefix}…</code>
              </td>
              <td>{k.name ?? '—'}</td>
              <td className="num">
                {k.rpm} (burst {k.burst})
              </td>
              <td>{k.last_used_at ? formatTime(k.last_used_at) : 'never'}</td>
              <td>
                {k.revoked_at ? (
                  <span className="pill bad">revoked</span>
                ) : (
                  <span className="pill ok">active</span>
                )}
              </td>
              <td>
                {k.revoked_at ? null : (
                  <button
                    type="button"
                    className="btn small danger"
                    onClick={() => void revoke(k.id)}
                  >
                    Revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="optional" />
        </label>
        <label>
          RPM
          <input type="number" min={1} value={rpm} onChange={(e) => setRpm(e.target.value)} />
        </label>
        <label>
          Burst
          <input type="number" min={1} value={burst} onChange={(e) => setBurst(e.target.value)} />
        </label>
        <button type="submit" className="btn">
          Create key
        </button>
      </form>
    </div>
  );
}

function TenantCard({
  tenant,
  spend,
  onChanged,
}: {
  tenant: Tenant;
  spend: number;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [budget, setBudget] = useState(microsToDollarsInput(tenant.monthly_budget_micros));
  const [error, setError] = useState<string | null>(null);
  const pct =
    tenant.monthly_budget_micros > 0
      ? Math.min(100, (spend / tenant.monthly_budget_micros) * 100)
      : 0;
  const disabled = tenant.disabled_at !== null;

  const patch = async (body: TenantPatchInput) => {
    setError(null);
    try {
      await patchTenant(tenant.id, body);
      onChanged();
    } catch (err) {
      setError(errMessage(err));
    }
  };

  const saveBudget = () => {
    const micros = dollarsToMicros(budget);
    if (micros === null) {
      setError('Budget must be a dollar amount like 5 or 2.50');
      return;
    }
    void patch({ monthly_budget_micros: micros });
  };

  return (
    <section className="card">
      <header className="card-head">
        <div>
          <h3>
            {tenant.name} <span className="pill">{tenant.plan}</span>
            {disabled ? <span className="pill bad">disabled</span> : null}
          </h3>
          <p className="muted small">
            This month: {formatMicros(spend)} of {formatMicros(tenant.monthly_budget_micros)}
          </p>
        </div>
        <button type="button" className="btn small" onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide' : 'Manage'}
        </button>
      </header>
      <div
        className="bar"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span
          style={{ width: `${pct}%` }}
          className={pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : 'ok'}
        />
      </div>
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {open ? (
        <>
          <div className="row">
            <label>
              Monthly budget (USD)
              <input value={budget} onChange={(e) => setBudget(e.target.value)} />
            </label>
            <button type="button" className="btn small" onClick={saveBudget}>
              Save budget
            </button>
            <label className="check">
              <input
                type="checkbox"
                checked={tenant.cache_exact}
                onChange={(e) => void patch({ cache_exact: e.target.checked })}
              />
              Exact cache
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={tenant.cache_semantic}
                onChange={(e) => void patch({ cache_semantic: e.target.checked })}
              />
              Semantic cache
            </label>
            <button
              type="button"
              className={`btn small ${disabled ? '' : 'danger'}`}
              onClick={() => void patch({ disabled: !disabled })}
            >
              {disabled ? 'Enable tenant' : 'Disable tenant'}
            </button>
          </div>
          <Keys tenant={tenant} />
        </>
      ) : null}
    </section>
  );
}

export function TenantsPage() {
  const tenants = useAsync(() => listTenants(), []);
  // Month-to-date spend per tenant, summed in integer micros from the daily timeseries.
  const spend = useAsync(async () => {
    const now = new Date();
    const rows = await getTimeseries('admin', {
      from: monthStartIso(now),
      to: now.toISOString(),
      bucket: 'day',
    });
    const byTenant = new Map<string, number[]>();
    for (const r of rows)
      byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r.spend_micros]);
    return new Map([...byTenant].map(([id, v]) => [id, sumMicros(v)]));
  }, []);

  const [name, setName] = useState('');
  const [plan, setPlan] = useState<Plan>('free');
  const [budget, setBudget] = useState('5');
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    const micros = dollarsToMicros(budget);
    if (micros === null) {
      setError('Budget must be a dollar amount like 5 or 2.50');
      return;
    }
    setError(null);
    try {
      await createTenant({ name: name.trim(), plan, monthly_budget_micros: micros });
      setName('');
      tenants.reload();
    } catch (err) {
      setError(errMessage(err));
    }
  };

  const refresh = () => {
    tenants.reload();
    spend.reload();
  };

  return (
    <div className="page">
      <h1>Tenants &amp; keys</h1>
      <section className="card">
        <h3>New tenant</h3>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label>
            Plan
            <select value={plan} onChange={(e) => setPlan(e.target.value as Plan)}>
              {PLANS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label>
            Monthly budget (USD)
            <input value={budget} onChange={(e) => setBudget(e.target.value)} />
          </label>
          <button type="submit" className="btn" disabled={name.trim() === ''}>
            Create tenant
          </button>
        </form>
        {error ? (
          <p className="error-text" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      {tenants.error ? (
        <p className="error-text" role="alert">
          {tenants.error.message}
        </p>
      ) : null}
      <div className="stack">
        {(tenants.data ?? []).map((t) => (
          <TenantCard
            key={t.id}
            tenant={t}
            spend={spend.data?.get(t.id) ?? 0}
            onChanged={refresh}
          />
        ))}
      </div>
    </div>
  );
}
