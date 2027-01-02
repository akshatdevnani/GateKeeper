/**
 * The `x-gatekeeper-trace` response header (ADR-043): a compact JSON array describing what each
 * pipeline stage decided and how long it took. Only requests authenticated with a `debug_trace`
 * key (demo/admin) get one; for every other key `createTrace` returns a shared no-op object, so
 * the hot path does no work. The header is never logged or stored; it contains a masked prompt
 * preview, which is why it is limited to those keys.
 *
 * This file is the contract. The dashboard copies these types instead of importing them.
 * Field names are short (`s` = stage, `ms` = duration, `d` = decision details).
 */

export const TRACE_HEADER = 'x-gatekeeper-trace';
/** Request header that simulates a provider outage; honoured only for `debug_trace` keys. */
export const FAULT_HEADER = 'x-gatekeeper-fault';
export const FAULT_PROVIDER_DOWN = 'provider_down';
export const MAX_TRACE_BYTES = 4096;
export const PREVIEW_CHARS = 300;

export interface TraceAuth {
  s: 'auth';
  ms: number;
  d: { tenant: string; plan: string; key: string };
}

export interface TraceLimits {
  s: 'limits';
  ms: number;
  d:
    | { allowed: true; remaining: number | null; reserved_micros: number | null }
    | { allowed: false; code: string | null; retry_after_s: number | null };
}

export interface TraceGuardrails {
  s: 'guardrails';
  ms: number;
  d: {
    /** Distinct values masked, per PII type (only types that were found). */
    pii: Record<string, number>;
    injection: { score: number; rules: string[] };
    blocked: boolean;
    /** The (masked) last user message, first 300 chars. Never logged or stored. */
    masked_preview: string;
  };
}

/** Why the semantic cache did not answer (ADR-047). Present whenever `semantic` is not `hit`. */
export type SemanticReason =
  | 'below_threshold'
  | 'no_entry'
  | 'embed_failed'
  | 'lookup_failed'
  | 'exact_hit'
  | 'pii'
  | 'unavailable'
  | 'tenant_disabled'
  | 'not_eligible'
  | 'no_store'
  | 'unusable_hit'
  | 'unverifiable'
  | 'no_verifier'
  | 'verifier_rejected'
  | 'verifier_failed';

export interface TraceCache {
  s: 'cache';
  ms: number;
  d: {
    exact: 'hit' | 'miss' | 'bypass';
    semantic: 'hit' | 'miss' | 'bypass' | 'skipped';
    reason?: SemanticReason;
    /** A hit's similarity, or the nearest row's on `below_threshold` and the verifier reasons. */
    similarity?: number;
    threshold?: number;
    /** The judge's decision on a candidate above the threshold (ADR-048). */
    verifier?: 'same' | 'different' | 'error';
    verifier_ms?: number;
  };
}

export interface TraceRoute {
  s: 'route';
  ms: number;
  d: {
    requested: string;
    needs: { tools: boolean; json: boolean; vision: boolean };
    auto?: { score: number; tier: 'small' | 'large'; reasons: string[] };
    candidates: string[];
  };
}

export interface TraceAttempt {
  model: string;
  /** `ok`, `simulated_503`, `skipped_circuit_open`, `http_<status>`, `timeout`, `network`, `aborted`. */
  outcome: string;
  ms: number;
}

export interface TraceProvider {
  s: 'provider';
  /** Time to the first client-visible byte for streams, to the full body otherwise. */
  ms: number;
  d: { attempts: TraceAttempt[]; fallback: boolean };
}

export interface TraceOutput {
  s: 'output';
  ms: number;
  d: { restored: number; leaks: number; format: 'ok' | 'violation' | 'none' };
}

export interface TraceTruncated {
  s: 'truncated';
  ms: 0;
  d: { dropped: number };
}

export type TraceStage =
  | TraceAuth
  | TraceLimits
  | TraceGuardrails
  | TraceCache
  | TraceRoute
  | TraceProvider
  | TraceOutput
  | TraceTruncated;

export interface Trace {
  readonly enabled: boolean;
  /** `performance.now()` when enabled, 0 otherwise: pass it back to `add` as `since`. */
  mark(): number;
  /** Records a stage. `build` only runs when tracing is on. */
  add<K extends Exclude<TraceStage['s'], 'truncated'>>(
    stage: K,
    since: number,
    build: () => Extract<TraceStage, { s: K }>['d'],
  ): void;
  /** The header value (at most 4 KB, ASCII only), or undefined when off or empty. */
  header(): string | undefined;
}

const OFF: Trace = {
  enabled: false,
  mark: () => 0,
  add: () => undefined,
  header: () => undefined,
};

const round = (n: number): number => Math.round(n * 100) / 100;

/** HTTP header values must be latin1 and single-line: escape everything outside printable ASCII. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Serialises the stages, dropping the tail (and appending a marker) until it fits `maxBytes`. */
export function serializeTrace(stages: readonly TraceStage[], maxBytes = MAX_TRACE_BYTES): string {
  const full = asciiJson(stages);
  if (full.length <= maxBytes) return full;
  const kept = [...stages];
  for (;;) {
    const dropped = stages.length - kept.length;
    const marker: TraceTruncated = { s: 'truncated', ms: 0, d: { dropped } };
    const text = asciiJson([...kept, marker]);
    if (text.length <= maxBytes || kept.length === 0) return text;
    kept.pop();
  }
}

/** The first `PREVIEW_CHARS` characters, without cutting a surrogate pair in half. */
export function previewOf(text: string): string {
  if (text.length <= PREVIEW_CHARS) return text;
  const code = text.charCodeAt(PREVIEW_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? PREVIEW_CHARS - 1 : PREVIEW_CHARS;
  return `${text.slice(0, end)}…`;
}

export function createTrace(enabled: boolean): Trace {
  if (!enabled) return OFF;
  const stages: TraceStage[] = [];
  return {
    enabled: true,
    mark: () => performance.now(),
    add(stage, since, build) {
      stages.push({ s: stage, ms: round(performance.now() - since), d: build() } as TraceStage);
    },
    header: () => (stages.length === 0 ? undefined : serializeTrace(stages)),
  };
}
