import type { PriceRow } from '../pricing/prices.ts';
import { UsageError, requireString, usdToMicros } from './common.ts';

export interface PriceSetValues {
  provider?: string | undefined;
  model?: string | undefined;
  'input-usd-per-mtok'?: string | undefined;
  'output-usd-per-mtok'?: string | undefined;
  'cached-input-usd-per-mtok'?: string | undefined;
  'effective-from'?: string | undefined;
}

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.(\d+))?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * ISO 8601 date (UTC midnight) or date-time with an explicit zone; anything else is a usage error.
 * Millisecond precision at most: Date and the `model_prices` CHECK constraint both stop there.
 */
export function parseEffectiveFrom(value: string): Date {
  const match = ISO.exec(value);
  if (match?.[4] !== undefined && match[4].length > 3) {
    throw new UsageError(`--effective-from "${value}" has more than 3 fractional-second digits`);
  }
  const date = match ? new Date(value) : undefined;
  if (!match || !date || Number.isNaN(date.getTime())) {
    throw new UsageError(
      `--effective-from "${value}" is not an ISO date; use 2026-12-01 or 2026-12-01T00:00:00Z`,
    );
  }
  // Date silently rolls 2026-02-31 over to March; reject it instead.
  const [, y, m, d] = match;
  const probe = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (probe.getUTCMonth() !== Number(m) - 1 || probe.getUTCDate() !== Number(d)) {
    throw new UsageError(`--effective-from "${value}" is not a real calendar date`);
  }
  return date;
}

/** Validates `price:set` flags (exact decimal USD per million tokens) into a price row. */
export function parsePriceSetArgs(values: PriceSetValues, now: Date = new Date()): PriceRow {
  const provider = requireString('provider', values.provider).trim();
  const model = requireString('model', values.model).trim();
  if (!provider || !model) throw new UsageError('--provider and --model must not be blank');
  const input = usdToMicros(requireString('input-usd-per-mtok', values['input-usd-per-mtok']));
  const output = usdToMicros(requireString('output-usd-per-mtok', values['output-usd-per-mtok']));
  const cachedRaw = values['cached-input-usd-per-mtok'];
  const cached = cachedRaw === undefined ? input : usdToMicros(cachedRaw);
  const effectiveRaw = values['effective-from'];
  return {
    provider,
    model,
    inputMicrosPerMtok: BigInt(input),
    outputMicrosPerMtok: BigInt(output),
    cachedInputMicrosPerMtok: BigInt(cached),
    effectiveFrom: effectiveRaw === undefined ? now : parseEffectiveFrom(effectiveRaw),
  };
}
