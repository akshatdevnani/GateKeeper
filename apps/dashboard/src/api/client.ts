import { api, asList, readJson } from './http.ts';
import type {
  ApiKeyInfo,
  CreatedKey,
  HealthSnapshot,
  ModelStats,
  Overview,
  Plan,
  ProviderStat,
  Readyz,
  StatsQuery,
  Tenant,
  TimeseriesRow,
  UsageFilters,
  UsagePage,
  UsageRow,
} from './types.ts';

export type Scope = 'admin' | 'public';

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

const statsBase = (scope: Scope) => (scope === 'public' ? '/api/public/stats' : '/api/stats');

// --- auth -------------------------------------------------------------------------------------

export type AuthState = { status: 'user'; login: string } | { status: 'anon'; configured: boolean };

export async function fetchMe(): Promise<AuthState> {
  const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
  if (res.ok) {
    const data = (await readJson(res)) as { login?: string } | null;
    if (typeof data?.login === 'string') return { status: 'user', login: data.login };
    return { status: 'anon', configured: true };
  }
  // 404: OAuth is not configured on this gateway (all-or-none env group).
  return { status: 'anon', configured: res.status !== 404 };
}

export async function logout(): Promise<void> {
  await api('/api/auth/logout', { method: 'POST', json: {} });
}

// --- stats ------------------------------------------------------------------------------------

export const getOverview = (scope: Scope, q: StatsQuery) =>
  api<Overview>(`${statsBase(scope)}/overview${qs({ ...q })}`);

export async function getTimeseries(scope: Scope, q: StatsQuery): Promise<TimeseriesRow[]> {
  return asList<TimeseriesRow>(await api(`${statsBase(scope)}/timeseries${qs({ ...q })}`));
}

export async function getModelStats(scope: Scope, q: StatsQuery): Promise<ModelStats> {
  const data = await api<unknown>(`${statsBase(scope)}/models${qs({ ...q })}`);
  if (Array.isArray(data)) return { models: data as ModelStats['models'], routes: [] };
  return {
    models: asList(data, 'models'),
    routes: asList(data, 'routes'),
  };
}

export async function getProviderStats(q: StatsQuery): Promise<ProviderStat[]> {
  return asList<ProviderStat>(await api(`/api/stats/providers${qs({ ...q })}`), 'providers');
}

export async function getUsage(
  filters: UsageFilters,
  before?: string,
  limit = 50,
): Promise<UsagePage> {
  const data = await api<unknown>(`/api/usage${qs({ ...filters, limit, before })}`);
  const rows = asList<UsageRow>(data);
  // `next_before` is an opaque `<iso>|<id>` cursor: pass it back verbatim.
  const cursor =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as { next_before?: string | null }).next_before
      : null;
  const next = typeof cursor === 'string' && cursor !== '' ? cursor : null;
  return { rows, next };
}

// --- admin ------------------------------------------------------------------------------------

export async function listTenants(): Promise<Tenant[]> {
  return asList<Tenant>(await api('/api/admin/tenants'));
}

export interface NewTenantInput {
  name: string;
  plan: Plan;
  monthly_budget_micros: number;
}

export const createTenant = (body: NewTenantInput) =>
  api<Tenant>('/api/admin/tenants', { method: 'POST', json: body });

export type TenantPatchInput = Partial<
  Pick<Tenant, 'monthly_budget_micros' | 'cache_exact' | 'cache_semantic'>
> & { disabled?: boolean };

export const patchTenant = (id: string, body: TenantPatchInput) =>
  api<Tenant>(`/api/admin/tenants/${id}`, { method: 'PATCH', json: body });

export async function listKeys(tenantId: string): Promise<ApiKeyInfo[]> {
  return asList<ApiKeyInfo>(await api(`/api/admin/tenants/${tenantId}/keys`));
}

export const createKey = (
  tenantId: string,
  body: { name?: string; rpm: number; burst: number; debug_trace?: boolean },
) => api<CreatedKey>(`/api/admin/tenants/${tenantId}/keys`, { method: 'POST', json: body });

export const revokeKey = (id: string) =>
  api<ApiKeyInfo>(`/api/admin/keys/${id}/revoke`, { method: 'POST', json: {} });

// --- health -----------------------------------------------------------------------------------

export const getProviderHealth = () => api<HealthSnapshot>('/api/health/providers');

/** /readyz answers 503 with a JSON body when not ready; both are data here, not errors. */
export async function getReadyz(): Promise<Readyz> {
  const res = await fetch('/readyz', { credentials: 'same-origin' });
  const data = (await readJson(res)) as Readyz | null;
  if (!data || typeof data.status !== 'string') throw new Error('Unexpected /readyz response');
  return data;
}
