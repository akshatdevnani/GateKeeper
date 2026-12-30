/**
 * Plan table (ADR-031): what each plan may use. A plan fixes the model tiers a tenant can reach
 * and the `max_tokens` bounds, which keeps the worst-case cost of one request bounded and known
 * before the upstream call (the budget reservation in the rate-limit work relies on that).
 * Plans are a code constant on purpose: changing one is a reviewed change, not a database edit.
 */
import type { PlanName } from './auth/store.ts';
import { ApiError } from './errors.ts';

export type Tier = 'small' | 'large';

export interface PlanLimits {
  /** Used (and sent upstream) when the request omits `max_tokens` (ADR-019). */
  readonly defaultMaxTokens: number;
  readonly maxMaxTokens: number;
  readonly tiers: readonly Tier[];
}

export const PLANS: Readonly<Record<PlanName, PlanLimits>> = {
  free: { defaultMaxTokens: 1024, maxMaxTokens: 4096, tiers: ['small'] },
  demo: { defaultMaxTokens: 512, maxMaxTokens: 1024, tiers: ['small', 'large'] },
  pro: { defaultMaxTokens: 2048, maxMaxTokens: 16_384, tiers: ['small', 'large'] },
  internal: { defaultMaxTokens: 4096, maxMaxTokens: 32_768, tiers: ['small', 'large'] },
};

export interface ResolvedMaxTokens {
  /** The cap in force for this request, for budget reservation. */
  readonly maxTokens: number;
  /** Body fields to merge into the upstream body (and which `max_*` field to drop). */
  readonly set: Record<string, number>;
  readonly drop: readonly string[];
}

function invalid(message: string): ApiError {
  return new ApiError(400, message, { code: 'invalid_request_body', param: 'max_tokens' });
}

/**
 * Validates `max_tokens` / `max_completion_tokens` against the plan (`max_completion_tokens`
 * wins when both are present) or, when absent or null, applies the plan default as `max_tokens`.
 */
export function resolveMaxTokens(
  plan: PlanName,
  body: Readonly<Record<string, unknown>>,
): ResolvedMaxTokens {
  const limits = PLANS[plan];
  const completion = body['max_completion_tokens'] ?? undefined;
  const legacy = body['max_tokens'] ?? undefined;
  const field = completion !== undefined ? 'max_completion_tokens' : 'max_tokens';
  const value = completion !== undefined ? completion : legacy;
  if (value === undefined) {
    return {
      maxTokens: limits.defaultMaxTokens,
      set: { max_tokens: limits.defaultMaxTokens },
      drop: ['max_completion_tokens'],
    };
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(`${field} must be a positive integer.`);
  }
  if (value > limits.maxMaxTokens) {
    throw invalid(`${field} must be at most ${limits.maxMaxTokens} on the ${plan} plan.`);
  }
  return {
    maxTokens: value,
    set: { [field]: value },
    drop: field === 'max_completion_tokens' ? ['max_tokens'] : ['max_completion_tokens'],
  };
}
