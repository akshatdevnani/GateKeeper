import { describe, expect, it } from 'vitest';
import { createPriceBook, findMissingPrices, summarisePrices } from './prices.ts';
import type { PriceRow } from './prices.ts';

const row = (provider: string, model: string, from: string, input = 1n): PriceRow => ({
  provider,
  model,
  inputMicrosPerMtok: input,
  outputMicrosPerMtok: input * 2n,
  cachedInputMicrosPerMtok: input,
  effectiveFrom: new Date(from),
});

const silent = { error: () => undefined };

async function bookOf(rows: PriceRow[]) {
  const book = createPriceBook(() => Promise.resolve(rows), silent);
  await book.load();
  return book;
}

describe('price book lookup', () => {
  it('picks the latest row effective at the given time', async () => {
    const book = await bookOf([
      row('mock', 'm', '2026-01-01T00:00:00Z', 1n),
      row('mock', 'm', '2026-06-01T00:00:00Z', 2n),
      row('mock', 'm', '2026-03-01T00:00:00Z', 3n),
    ]);
    expect(book.lookup('mock', 'm', new Date('2026-02-01T00:00:00Z'))?.inputMicrosPerMtok).toBe(1n);
    expect(book.lookup('mock', 'm', new Date('2026-03-01T00:00:00Z'))?.inputMicrosPerMtok).toBe(3n);
    expect(book.lookup('mock', 'm', new Date('2027-01-01T00:00:00Z'))?.inputMicrosPerMtok).toBe(2n);
  });

  it('does not use a future price yet, and returns undefined before any row', async () => {
    const book = await bookOf([row('mock', 'm', '2026-06-01T00:00:00Z')]);
    expect(book.lookup('mock', 'm', new Date('2026-05-31T23:59:59Z'))).toBeUndefined();
  });

  it('returns undefined for an unknown model or provider', async () => {
    const book = await bookOf([row('mock', 'm', '2026-01-01T00:00:00Z')]);
    expect(book.lookup('mock', 'other', new Date())).toBeUndefined();
    expect(book.lookup('groq', 'm', new Date())).toBeUndefined();
  });

  it('keeps the last good copy when a refresh fails', async () => {
    let fail = false;
    const errors: unknown[] = [];
    const book = createPriceBook(
      () =>
        fail
          ? Promise.reject(new Error('db down'))
          : Promise.resolve([row('a', 'b', '2026-01-01T00:00:00Z')]),
      { error: (obj) => errors.push(obj) },
      10,
    );
    await book.load();
    fail = true;
    book.start();
    await new Promise((r) => setTimeout(r, 60));
    book.stop();
    expect(errors.length).toBeGreaterThan(0);
    expect(book.lookup('a', 'b', new Date())).toBeDefined();
  });
});

describe('missing-price boot check', () => {
  it('lists catalogue models without a price effective now', async () => {
    const book = await bookOf([
      row('groq', 'openai/gpt-oss-20b', '2026-01-01T00:00:00Z'),
      row('mock', 'future', '2999-01-01T00:00:00Z'),
    ]);
    const missing = findMissingPrices(
      [
        { provider: 'groq', id: 'groq/openai/gpt-oss-20b' },
        { provider: 'groq', id: 'groq/unknown/model' },
        { provider: 'mock', id: 'mock/future' },
      ],
      book,
      new Date('2026-11-30T00:00:00Z'),
    );
    expect(missing).toEqual(['groq/unknown/model', 'mock/future']);
  });

  it('is empty when everything is priced', async () => {
    const book = await bookOf([row('mock', 'mock-small', '2026-01-01T00:00:00Z')]);
    expect(
      findMissingPrices([{ provider: 'mock', id: 'mock/mock-small' }], book, new Date()),
    ).toEqual([]);
  });
});

describe('summarisePrices', () => {
  it('reports the current row plus future and older counts', () => {
    const [s] = summarisePrices(
      [
        row('mock', 'm', '2026-01-01T00:00:00Z'),
        row('mock', 'm', '2026-03-01T00:00:00Z'),
        row('mock', 'm', '2026-05-01T00:00:00Z'),
        row('mock', 'm', '2999-01-01T00:00:00Z'),
      ],
      new Date('2026-04-01T00:00:00Z'),
    );
    expect(s?.current?.effectiveFrom.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect([s?.future, s?.older]).toEqual([2, 1]);
  });
});
