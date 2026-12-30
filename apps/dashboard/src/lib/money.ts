/** Money is integer micro-dollars everywhere; convert to a display string only at the edge. */

const MICROS_PER_DOLLAR = 1_000_000;

export function sumMicros(values: readonly number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

export function formatMicros(micros: number): string {
  if (micros === 0) return '$0.00';
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(micros);
  const dollars = abs / MICROS_PER_DOLLAR;
  if (abs >= MICROS_PER_DOLLAR) return `${sign}$${dollars.toFixed(2)}`;
  // Under a dollar: keep sub-cent precision (up to 6 decimals), trimmed to at least 2.
  return `${sign}$${dollars.toFixed(6).replace(/(\.\d{2}\d*?)0+$/, '$1')}`;
}

/** Parses a dollar string like "5" or "2.50" into integer micros; null when invalid. */
export function dollarsToMicros(input: string): number | null {
  const m = /^\s*(\d+)(?:\.(\d{1,6}))?\s*$/.exec(input);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? '').padEnd(6, '0'));
  const micros = whole * MICROS_PER_DOLLAR + frac;
  return Number.isSafeInteger(micros) ? micros : null;
}

export function microsToDollarsInput(micros: number): string {
  return (micros / MICROS_PER_DOLLAR).toFixed(2);
}

/** Chart axes only: a float is fine for plotting, never for totals. */
export function microsToDollars(micros: number): number {
  return micros / MICROS_PER_DOLLAR;
}
