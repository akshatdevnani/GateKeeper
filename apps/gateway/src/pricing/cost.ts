/** Prices per million tokens, in micro-dollars, as exact bigints (ADR-008). */
export interface TokenPrices {
  readonly inputMicrosPerMtok: bigint;
  readonly outputMicrosPerMtok: bigint;
  readonly cachedInputMicrosPerMtok: bigint;
}

export interface TokenCounts {
  inputTokens?: number | null | undefined;
  cachedInputTokens?: number | null | undefined;
  outputTokens?: number | null | undefined;
}

const MILLION = 1_000_000n;

function toCount(value: number | null | undefined): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.floor(value));
}

/**
 * Cost of one request in integer micro-dollars. `inputTokens` includes the cached ones, so the
 * uncached part is `max(input - cached, 0)`. Null or missing counts are 0.
 *
 * The division rounds UP: a request never costs less than it did, and the overstatement is under
 * $0.000001 per request, which is the conservative direction for budgets (ADR-025). The result
 * stays a bigint: it can exceed Number.MAX_SAFE_INTEGER while still fitting a Postgres bigint.
 */
export function computeCostMicros(price: TokenPrices, tokens: TokenCounts): bigint {
  const input = toCount(tokens.inputTokens);
  const cached = toCount(tokens.cachedInputTokens);
  const output = toCount(tokens.outputTokens);
  const uncached = input > cached ? input - cached : 0n;
  const total =
    uncached * price.inputMicrosPerMtok +
    cached * price.cachedInputMicrosPerMtok +
    output * price.outputMicrosPerMtok;
  return (total + MILLION - 1n) / MILLION;
}
