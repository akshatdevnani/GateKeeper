/** Response shapes for the stats, usage, admin, auth and health endpoints (design sections 4-6). */

export interface Overview {
  requests: number;
  errors: number;
  spend_micros: number;
  saved_micros: number;
  cache: { hit: number; semantic: number; miss: number; bypass: number };
  overhead_ms: { p50: number | null; p95: number | null };
  latency_ms: { p50: number | null; p95: number | null };
  fallbacks: number;
}

export interface TimeseriesRow {
  t: string;
  tenant_id: string;
  tenant_name: string;
  requests: number;
  spend_micros: number;
  saved_micros: number;
  hit: number;
  semantic: number;
  miss: number;
  bypass: number;
  errors: number;
  fallbacks: number;
}

export interface ModelStat {
  model: string;
  provider: string;
  requests: number;
  p50_ms: number | null;
  p95_ms: number | null;
  ttft_p50_ms: number | null;
  spend_micros: number;
}

export interface RouteStat {
  route: string;
  model: string;
  requests: number;
}

export interface ModelStats {
  models: ModelStat[];
  routes: RouteStat[];
}

export interface ProviderStat {
  provider: string;
  requests: number;
  errors: number;
  error_rate: number;
  fallbacks: number;
}

export interface UsageRow {
  ts: string;
  request_id: string;
  tenant_name: string;
  key_prefix: string | null;
  route: string | null;
  model: string;
  provider: string;
  status: number;
  cache: string;
  input_tokens: number;
  output_tokens: number;
  cost_micros: number;
  ttft_ms: number | null;
  latency_ms: number | null;
  overhead_ms: number | null;
  fallback: boolean;
  attempts: number;
  client_aborted: boolean;
  error_code: string | null;
}

export interface UsagePage {
  rows: UsageRow[];
  /** Cursor for the next page; null when there is nothing more. */
  next: string | null;
}

export interface UsageFilters {
  tenant?: string;
  status?: string;
  cache?: string;
  provider?: string;
}

export interface StatsQuery {
  from: string;
  to: string;
  tenant?: string;
  bucket?: 'hour' | 'day';
}

export type Plan = 'free' | 'pro' | 'demo' | 'internal';

export interface Tenant {
  id: string;
  name: string;
  plan: Plan;
  monthly_budget_micros: number;
  prompt_logging: boolean;
  cache_exact: boolean;
  cache_semantic: boolean;
  created_at: string;
  disabled_at: string | null;
}

export interface ApiKeyInfo {
  id: string;
  tenant_id: string;
  prefix: string;
  name: string | null;
  rpm: number;
  burst: number;
  debug_trace: boolean;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export type CreatedKey = ApiKeyInfo & { key: string };

export interface ProviderHealth {
  id: string;
  state: 'closed' | 'open' | 'half_open';
  recentFailures: number;
  openedAgoMs?: number;
  reopensInMs?: number;
}

export interface HealthSnapshot {
  replica: string;
  providers: ProviderHealth[];
  models: { id: string; ttfbEwmaMs: number }[];
}

export interface Readyz {
  status: string;
  checks?: Record<string, string>;
  redis?: string;
}
