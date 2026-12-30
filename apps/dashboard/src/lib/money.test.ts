import { describe, expect, it } from 'vitest';
import { dollarsToMicros, formatMicros, sumMicros } from './money.ts';

describe('money', () => {
  it('formats micro-dollars', () => {
    expect(formatMicros(0)).toBe('$0.00');
    expect(formatMicros(340)).toBe('$0.00034');
    expect(formatMicros(500_000)).toBe('$0.50');
    expect(formatMicros(2_345_678)).toBe('$2.35');
    expect(formatMicros(-1_500_000)).toBe('-$1.50');
  });

  it('sums integers exactly (no float drift)', () => {
    expect(sumMicros(Array.from({ length: 10 }, () => 100_000))).toBe(1_000_000);
  });

  it('parses dollar input to integer micros', () => {
    expect(dollarsToMicros('5')).toBe(5_000_000);
    expect(dollarsToMicros('2.50')).toBe(2_500_000);
    expect(dollarsToMicros('0.000001')).toBe(1);
    expect(dollarsToMicros('1.1234567')).toBeNull();
    expect(dollarsToMicros('abc')).toBeNull();
    expect(dollarsToMicros('-1')).toBeNull();
  });
});
