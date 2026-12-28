import { describe, expect, it } from 'vitest';
import { UsageError, formatMicros, parsePositiveInt, usdToMicros } from './common.ts';

describe('parsePositiveInt', () => {
  it('accepts 1..2147483647 and rejects everything else as a usage error', () => {
    expect(parsePositiveInt('rpm', '1')).toBe(1);
    expect(parsePositiveInt('rpm', '2147483647')).toBe(2147483647);
    for (const bad of ['0', '2147483648', '99999999999999999999', '-1', '1.5', '1e3', '', 'abc']) {
      expect(() => parsePositiveInt('rpm', bad), bad).toThrow(UsageError);
    }
    expect(() => parsePositiveInt('rpm', undefined)).toThrow(UsageError);
  });
});

describe('usdToMicros', () => {
  it.each([
    ['0.000001', 1],
    ['5', 5_000_000],
    ['0.1', 100_000],
    ['1.5', 1_500_000],
    ['12.345678', 12_345_678],
    ['0', 0],
  ])('%s -> %d', (input, expected) => {
    expect(usdToMicros(input)).toBe(expected);
  });

  it.each(['1.2345678', '-1', '1e3', '', '.5', '1.', 'abc', '1,5', '99999999999999999999'])(
    'rejects %j',
    (input) => {
      expect(() => usdToMicros(input)).toThrow(UsageError);
    },
  );

  it('formats micro-dollars back to dollars', () => {
    expect(formatMicros(5_000_000)).toBe('$5');
    expect(formatMicros(1)).toBe('$0.000001');
    expect(formatMicros(1_500_000)).toBe('$1.5');
  });
});
