import { describe, expect, it } from 'vitest';
import {
  cosine,
  embedBatch,
  evaluate,
  fakeEmbed,
  loadDataset,
  metricsAt,
  buildQueries,
  nearestBases,
  percentile,
  sweepThresholds,
} from './run.ts';
import type { EvalItem } from './run.ts';

describe('dataset', () => {
  const items = loadDataset();

  it('has 100 items with non-empty fields and unique ids and texts', () => {
    expect(items).toHaveLength(100);
    for (const item of items) {
      for (const value of [item.id, item.domain, item.base, item.paraphrase, item.negative]) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
    expect(new Set(items.map((i) => i.id)).size).toBe(100);
    const texts = items.flatMap((i) => [i.base, i.paraphrase, i.negative]);
    expect(new Set(texts.map((t) => t.toLowerCase())).size).toBe(300);
    expect(new Set(items.map((i) => i.domain)).size).toBeGreaterThanOrEqual(10);
  });
});

describe('metrics', () => {
  const items: EvalItem[] = [0, 1].map((i) => ({
    id: `x${i}`,
    domain: 'd',
    base: `base ${i}`,
    paraphrase: `para ${i}`,
    negative: `neg ${i}`,
  }));
  const vectors = {
    bases: [
      [1, 0],
      [0, 1],
    ],
    paraphrases: [
      [1, 0], // hits own base, sim 1
      [1, 0], // hits the wrong base, sim 1
    ],
    negatives: [
      [0.96, 0.28], // sim 0.96 to base 0
      [0.6, 0.8], // sim 0.8 to base 1
    ],
  };

  it('computes hit, wrong-hit and negative false-hit rates', () => {
    const queries = buildQueries(items);
    const qv = [
      vectors.paraphrases[0],
      vectors.negatives[0],
      vectors.paraphrases[1],
      vectors.negatives[1],
    ];
    const nearest = nearestBases(queries, qv as number[][], vectors.bases);

    const at90 = metricsAt(nearest, 0.9);
    expect(at90).toMatchObject({ hits: 3, wrongHits: 2, paraphraseHits: 1, negativeHits: 1 });
    expect(at90.hitRate).toBeCloseTo(0.5);
    expect(at90.wrongHitRate).toBeCloseTo(2 / 3);
    expect(at90.negativeFalseHitRate).toBeCloseTo(0.5);

    const at98 = metricsAt(nearest, 0.98);
    expect(at98).toMatchObject({ hits: 2, wrongHits: 1, negativeHits: 0 });
    expect(at98.wrongHitRate).toBeCloseTo(0.5);

    const at70 = metricsAt(nearest, 0.7);
    expect(at70).toMatchObject({ hits: 4, wrongHits: 3, negativeHits: 2 });

    expect(metricsAt(nearest, 1.0001).wrongHitRate).toBe(0);
  });

  it('lists wrong hits with the matched base', () => {
    const result = evaluate(items, vectors, [0.9]);
    expect(result.wrongHits.map((w) => [w.kind, w.id, w.matchedBase])).toEqual([
      ['paraphrase', 'x1', 'base 0'],
      ['negative', 'x0', 'base 0'],
    ]);
  });

  it('has helpers that behave', () => {
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([2, 0], [5, 0])).toBeCloseTo(1);
    expect(percentile([5, 1, 3, 2, 4, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([5, 1, 3, 2, 4, 6, 7, 8, 9, 10], 95)).toBe(10);
    const sweep = sweepThresholds();
    expect(sweep).toHaveLength(20);
    expect(sweep[0]).toBe(0.8);
    expect(sweep.at(-1)).toBe(0.99);
  });
});

describe('fake embedder end to end', () => {
  it('scores the real dataset without network', () => {
    const items = loadDataset();
    const embed = (texts: string[]) => texts.map((t) => fakeEmbed(t));
    const result = evaluate(
      items,
      {
        bases: embed(items.map((i) => i.base)),
        paraphrases: embed(items.map((i) => i.paraphrase)),
        negatives: embed(items.map((i) => i.negative)),
      },
      [0.9, 0.95, 0.98],
    );
    expect(result.thresholds).toHaveLength(3);
    expect(result.sweep).toHaveLength(20);
    for (let i = 1; i < result.sweep.length; i++) {
      expect(result.sweep[i]?.hits).toBeLessThanOrEqual(result.sweep[i - 1]?.hits as number);
    }
    for (const m of result.thresholds) {
      expect(m.hitRate).toBeGreaterThanOrEqual(0);
      expect(m.hitRate).toBeLessThanOrEqual(1);
      expect(m.wrongHits).toBe(m.paraphraseWrongBase + m.negativeHits);
    }
  });
});

describe('embedBatch', () => {
  const embedding = [0.1, 0.2];
  const ok = () =>
    new Response(JSON.stringify({ data: [{ index: 0, embedding }] }), { status: 200 });

  it('retries 429 honouring Retry-After, then succeeds', async () => {
    const delays: number[] = [];
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return Promise.resolve(
        calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '2' } }) : ok(),
      );
    }) as typeof fetch;
    const out = await embedBatch(
      {
        baseUrl: 'http://x/v1/',
        apiKey: 'k',
        model: 'm',
        dimensions: 2,
        fetchImpl,
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      },
      ['hi'],
    );
    expect(out).toEqual([embedding]);
    expect(delays).toEqual([2000]);
  });

  it('does not retry 400', async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return Promise.resolve(new Response('', { status: 400 }));
    }) as typeof fetch;
    await expect(
      embedBatch({ baseUrl: 'http://x', apiKey: 'k', model: 'm', dimensions: 2, fetchImpl }, [
        'hi',
      ]),
    ).rejects.toThrow('HTTP 400');
    expect(calls).toBe(1);
  });

  it('keeps response order when the provider omits index (Gemini)', async () => {
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] }), {
          status: 200,
        }),
      )) as typeof fetch;
    const out = await embedBatch(
      { baseUrl: 'http://x', apiKey: 'k', model: 'm', dimensions: 2, fetchImpl },
      ['a', 'b'],
    );
    expect(out).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });
});
