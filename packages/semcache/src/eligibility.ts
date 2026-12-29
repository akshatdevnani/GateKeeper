import { isTextOnly, semanticInput } from './canonical.ts';
import type { ChatBody } from './canonical.ts';

export const DEFAULT_MAX_TEMPERATURE = 0.2;

export interface EligibilityOptions {
  /** Highest temperature that may be cached; default 0.2. */
  maxTemperature?: number;
  tenantExact: boolean;
  tenantSemantic: boolean;
  /** The `x-gatekeeper-cache: no-store` request header was sent. */
  noStore: boolean;
  /** The PII masker found something in the request (ADR-012: semantic cache is skipped). */
  piiDetected: boolean;
}

export interface Eligibility {
  exact: boolean;
  semantic: boolean;
  /** `eligible`, or the first rule that excluded the cache(s). */
  reason: string;
}

/** Why a request can never be cached at all, or null. */
function commonBypass(body: ChatBody, opts: EligibilityOptions): string | null {
  if (opts.noStore) return 'no-store';
  const maxTemperature = opts.maxTemperature ?? DEFAULT_MAX_TEMPERATURE;
  const temperature = body['temperature'];
  // A missing temperature means the provider default (1.0), which is not deterministic enough.
  if (typeof temperature !== 'number' || temperature > maxTemperature) return 'temperature';
  for (const field of ['tools', 'functions', 'tool_choice', 'function_call']) {
    if (body[field] !== undefined && body[field] !== null) return 'tools';
  }
  if (body['logprobs'] === true || body['top_logprobs'] !== undefined) return 'logprobs';
  if (typeof body['n'] === 'number' && body['n'] > 1) return 'n';
  return null;
}

function semanticBypass(body: ChatBody, opts: EligibilityOptions): string | null {
  if (!opts.tenantSemantic) return 'tenant-semantic-off';
  if (opts.piiDetected) return 'pii';
  if (semanticInput(body) === null) return 'not-single-turn';
  const messages = body['messages'];
  if (!Array.isArray(messages) || !messages.every(isTextOnly)) return 'not-text-only';
  return null;
}

/** Decides which caches may be consulted and filled for a request. */
export function eligibility(body: ChatBody, opts: EligibilityOptions): Eligibility {
  const common = commonBypass(body, opts);
  if (common !== null) return { exact: false, semantic: false, reason: common };
  const exact = opts.tenantExact;
  const semanticReason = semanticBypass(body, opts);
  const semantic = semanticReason === null;
  if (!exact && !semantic) {
    return { exact, semantic, reason: semanticReason ?? 'tenant-exact-off' };
  }
  if (!exact) return { exact, semantic, reason: 'tenant-exact-off' };
  return { exact, semantic, reason: semanticReason ?? 'eligible' };
}
