import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { UsageError } from './common.ts';
import { parseEffectiveFrom, parsePriceSetArgs } from './price-args.ts';

const valid = {
  provider: 'groq',
  model: 'openai/gpt-oss-20b',
  'input-usd-per-mtok': '0.075',
  'output-usd-per-mtok': '0.3',
};
const now = new Date('2026-11-30T00:00:00Z');

describe('price:set argument parsing', () => {
  it('converts exact decimals, defaults cached to input and effective-from to now', () => {
    const price = parsePriceSetArgs(valid, now);
    expect(price).toEqual({
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      inputMicrosPerMtok: 75_000n,
      outputMicrosPerMtok: 300_000n,
      cachedInputMicrosPerMtok: 75_000n,
      effectiveFrom: now,
    });
  });

  it('accepts an explicit cached price and effective date', () => {
    const price = parsePriceSetArgs(
      { ...valid, 'cached-input-usd-per-mtok': '0.01', 'effective-from': '2026-12-01' },
      now,
    );
    expect(price.cachedInputMicrosPerMtok).toBe(10_000n);
    expect(price.effectiveFrom.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it.each([
    { provider: undefined },
    { model: '' },
    { 'input-usd-per-mtok': undefined },
    { 'output-usd-per-mtok': '1.2345678' },
    { 'input-usd-per-mtok': '-1' },
    { 'cached-input-usd-per-mtok': 'abc' },
    { 'effective-from': 'tomorrow' },
    { 'effective-from': '2026-02-31' },
    { 'effective-from': '2026-12-01T00:00:00' },
  ])('rejects %j as a usage error', (override) => {
    expect(() => parsePriceSetArgs({ ...valid, ...override }, now)).toThrow(UsageError);
  });

  it('parses date-times with an explicit zone', () => {
    expect(parseEffectiveFrom('2026-12-01T05:30:00+05:30').toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });

  it('accepts up to 3 fractional digits and rejects more (the column is millisecond-exact)', () => {
    expect(parseEffectiveFrom('2026-12-01T00:00:00.123Z').toISOString()).toBe(
      '2026-12-01T00:00:00.123Z',
    );
    expect(parseEffectiveFrom('2026-12-01T00:00:00.1Z').getUTCMilliseconds()).toBe(100);
    expect(() => parseEffectiveFrom('2026-12-01T00:00:00.1234Z')).toThrow(UsageError);
    expect(() => parseEffectiveFrom('2026-12-01T00:00:00.123456+05:30')).toThrow(UsageError);
  });
});

describe('admin CLI exit codes', () => {
  it.each([
    ['price:set', '--provider', 'mock'],
    ['price:set', '--provider', 'mock', '--model', 'm', '--input-usd-per-mtok', 'x'],
    ['price:list', '--bogus'],
  ])('%s with bad arguments exits 2 before touching the database', (...args) => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./admin.ts', import.meta.url)), ...args],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(2);
  });
});
