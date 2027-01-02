/**
 * Mirror of the `x-gatekeeper-trace` contract (design section 2, ADR-043). The gateway owns the
 * source of truth in apps/gateway/src/trace.ts; this file is a copy so it is easy to re-align.
 * Parsing is defensive: unknown stages and missing fields never throw.
 */

export const STAGE_ORDER = [
  'auth',
  'route',
  'limits',
  'guardrails',
  'cache',
  'provider',
  'output',
] as const;
export type StageName = (typeof STAGE_ORDER)[number];

export interface AuthDetail {
  tenant?: string;
  plan?: string;
  key?: string;
}
/** `{allowed:true, remaining, reserved_micros}` or `{allowed:false, code, retry_after_s}`. */
export interface LimitsDetail {
  allowed?: boolean;
  remaining?: number | null;
  reserved_micros?: number | null;
  code?: string | null;
  retry_after_s?: number | null;
}
export interface GuardrailsDetail {
  pii?: Record<string, number>;
  injection?: { score?: number; rules?: string[] };
  blocked?: boolean;
  masked_preview?: string;
}
export interface CacheDetail {
  exact?: string;
  semantic?: string;
  /** Why the semantic cache did not answer (gateway ADR-047). */
  reason?: string;
  similarity?: number;
  threshold?: number;
  /** The judge's decision on a candidate above the threshold (gateway ADR-048). */
  verifier?: 'same' | 'different' | 'error';
  verifier_ms?: number;
}
export interface RouteDetail {
  requested?: string;
  needs?: { tools?: boolean; json?: boolean; vision?: boolean };
  auto?: { score?: number; tier?: 'small' | 'large'; reasons?: string[] };
  candidates?: string[];
}
export interface ProviderAttempt {
  model: string;
  outcome: string;
  ms: number;
}
export interface ProviderDetail {
  attempts?: ProviderAttempt[];
  fallback?: boolean;
}
export interface OutputDetail {
  restored?: number;
  leaks?: number;
  format?: string;
}

export interface StageDetailMap {
  auth: AuthDetail;
  limits: LimitsDetail;
  guardrails: GuardrailsDetail;
  cache: CacheDetail;
  route: RouteDetail;
  provider: ProviderDetail;
  output: OutputDetail;
}

export interface TraceStage {
  /** Stage name; unknown names are kept as plain strings (e.g. `truncated`). */
  s: string;
  ms: number;
  d: Record<string, unknown>;
}

export type Trace = TraceStage[];

export function isStageName(s: string): s is StageName {
  return (STAGE_ORDER as readonly string[]).includes(s);
}

export function parseTrace(header: string | null | undefined): Trace | null {
  if (!header) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(header);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const stages: Trace = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.s !== 'string') continue;
    const d =
      typeof rec.d === 'object' && rec.d !== null && !Array.isArray(rec.d)
        ? (rec.d as Record<string, unknown>)
        : {};
    stages.push({ s: rec.s, ms: typeof rec.ms === 'number' ? rec.ms : 0, d });
  }
  return stages;
}

/** Typed accessor for a stage's detail object. */
export function stageDetail<K extends StageName>(trace: Trace | null, name: K): StageDetailMap[K] {
  const found = trace?.find((st) => st.s === name);
  const detail: unknown = found?.d ?? {};
  return detail as StageDetailMap[K];
}

export type StripState = 'done' | 'blocked' | 'skipped' | 'truncated';

export interface StripStep {
  name: StageName;
  state: StripState;
  ms: number | null;
  summary: string;
}

function summarize(name: StageName, d: Record<string, unknown>): string {
  switch (name) {
    case 'auth': {
      const a = d as AuthDetail;
      return [a.tenant, a.plan].filter(Boolean).join(' · ');
    }
    case 'limits': {
      const l = d as LimitsDetail;
      if (l.allowed === false) {
        return l.retry_after_s != null ? `denied · retry ${l.retry_after_s}s` : 'denied';
      }
      return l.remaining == null ? 'allowed' : `${l.remaining} left`;
    }
    case 'guardrails': {
      const g = d as GuardrailsDetail;
      const pii = Object.values(g.pii ?? {}).reduce((a, b) => a + b, 0);
      if (g.blocked) return 'blocked';
      return pii > 0 ? `${pii} PII masked` : 'clean';
    }
    case 'cache': {
      const c = d as CacheDetail;
      if (c.exact === 'hit') return 'exact hit';
      if (c.semantic === 'hit') {
        const sim =
          c.similarity === undefined ? 'semantic hit' : `semantic ${c.similarity.toFixed(3)}`;
        return c.verifier === 'same' ? `${sim} · judge same` : sim;
      }
      if (c.exact === 'bypass') {
        return c.reason ? `bypass · ${c.reason.replaceAll('_', ' ')}` : 'bypass';
      }
      if (c.reason === 'verifier_rejected') {
        const sim = c.similarity === undefined ? '' : ` (similar ${c.similarity.toFixed(3)})`;
        return `miss · judge: different${sim}`;
      }
      if (c.reason === 'verifier_failed') return 'miss · judge failed';
      if (c.reason === 'below_threshold' && c.similarity !== undefined) {
        const threshold = c.threshold === undefined ? '' : ` < ${c.threshold.toFixed(2)}`;
        return `miss · nearest ${c.similarity.toFixed(2)}${threshold}`;
      }
      return c.reason ? `miss · ${c.reason.replaceAll('_', ' ')}` : 'miss';
    }
    case 'route': {
      const r = d as RouteDetail;
      if (r.auto?.tier) return `auto → ${r.auto.tier}`;
      return r.candidates?.[0] ?? r.requested ?? '';
    }
    case 'provider': {
      const p = d as ProviderDetail;
      const last = p.attempts?.[p.attempts.length - 1];
      return p.fallback ? `fallback → ${last?.model ?? ''}` : (last?.model ?? '');
    }
    case 'output': {
      const o = d as OutputDetail;
      return o.restored ? `${o.restored} restored` : (o.format ?? '');
    }
  }
}

/**
 * Turns a trace into the seven fixed pipeline steps. A stage missing from the trace was never
 * reached (a cache hit skips provider; streams have no output stage), unless a `truncated`
 * marker says the tail was dropped to fit the header, in which case it is "truncated", not
 * "skipped". The stage that stopped the request (guardrails blocked, limits denied, or the last
 * reached stage on an HTTP error) is marked blocked.
 */
export function buildStrip(trace: Trace | null, httpStatus: number): StripStep[] {
  const reached = new Map<string, TraceStage>();
  for (const st of trace ?? []) reached.set(st.s, st);
  const truncated = reached.has('truncated');
  const lastReached = [...STAGE_ORDER].reverse().find((n) => reached.has(n));
  return STAGE_ORDER.map((name): StripStep => {
    const st = reached.get(name);
    if (!st) {
      return { name, state: truncated ? 'truncated' : 'skipped', ms: null, summary: '' };
    }
    const guardBlocked = name === 'guardrails' && (st.d as GuardrailsDetail).blocked === true;
    const limitDenied = name === 'limits' && (st.d as LimitsDetail).allowed === false;
    const failedHere = httpStatus >= 400 && name === lastReached;
    return {
      name,
      state: guardBlocked || limitDenied || failedHere ? 'blocked' : 'done',
      ms: st.ms,
      summary: summarize(name, st.d),
    };
  });
}
