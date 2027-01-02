import { describe, expect, it } from 'vitest';
import {
  cosine,
  embedBatch,
  evaluate,
  fakeEmbed,
  computeNearest,
  judgeCandidates,
  judgePair,
  judgedMetricsAt,
  judgeUserMessage,
  JUDGE_SYSTEM_PROMPT,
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

describe('embedBatch with a task type (native Gemini API)', () => {
  it('posts batchEmbedContents with the task type and dims, key in a header', async () => {
    const seen: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchImpl = ((url: string, init: RequestInit) => {
      seen.push({
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string),
      });
      return Promise.resolve(
        new Response(JSON.stringify({ embeddings: [{ values: [1, 0] }, { values: [0, 1] }] }), {
          status: 200,
        }),
      );
    }) as unknown as typeof fetch;
    const out = await embedBatch(
      {
        baseUrl: 'http://x/v1beta/',
        apiKey: 'secret',
        model: 'gemini-embedding-001',
        dimensions: 2,
        taskType: 'SEMANTIC_SIMILARITY',
        fetchImpl,
      },
      ['a', 'b'],
    );
    expect(out).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(seen[0]?.url).toBe('http://x/v1beta/models/gemini-embedding-001:batchEmbedContents');
    expect(seen[0]?.headers['x-goog-api-key']).toBe('secret');
    expect(seen[0]?.url).not.toContain('secret');
    expect(seen[0]?.body).toEqual({
      requests: ['a', 'b'].map((text) => ({
        model: 'models/gemini-embedding-001',
        content: { parts: [{ text }] },
        taskType: 'SEMANTIC_SIMILARITY',
        outputDimensionality: 2,
      })),
    });
  });

  it('retries 429 and rejects a wrong dimension', async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return Promise.resolve(
        calls === 1
          ? new Response('', { status: 429 })
          : new Response(JSON.stringify({ embeddings: [{ values: [1, 0, 0] }] }), { status: 200 }),
      );
    }) as typeof fetch;
    const delays: number[] = [];
    await expect(
      embedBatch(
        {
          baseUrl: 'http://x',
          apiKey: 'k',
          model: 'm',
          dimensions: 2,
          taskType: 'SEMANTIC_SIMILARITY',
          fetchImpl,
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        },
        ['a'],
      ),
    ).rejects.toThrow('expected 2 dimensions, got 3');
    expect(delays).toEqual([60_000]);
  });
});

describe('similarityExtremes', () => {
  it('reports the lowest own-base paraphrase and the highest negative', () => {
    const items: EvalItem[] = [0, 1].map((i) => ({
      id: `x${i}`,
      domain: 'd',
      base: `b${i}`,
      paraphrase: `p${i}`,
      negative: `n${i}`,
    }));
    const result = evaluate(
      items,
      {
        bases: [
          [1, 0],
          [0, 1],
        ],
        paraphrases: [
          [0.8, 0.6],
          [0.6, 0.8],
        ],
        negatives: [
          [0.28, 0.96],
          [0.6, 0.8],
        ],
      },
      [0.9],
    );
    expect(result.extremes).toEqual({
      minParaphraseOwn: 0.8,
      maxNegative: 0.96,
      maxParaphraseWrongBase: null,
    });
  });
});

describe('judge stage', () => {
  const reply = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  const opts = (fetchImpl: typeof fetch) => ({
    baseUrl: 'http://x/v1/',
    apiKey: 'k',
    model: 'judge',
    fetchImpl,
    sleep: () => Promise.resolve(),
  });

  it('posts a strict, deterministic request with the questions as JSON data', async () => {
    let seen: {
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    } | null = null;
    const fetchImpl = ((url: string, init: RequestInit) => {
      seen = {
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      };
      return Promise.resolve(reply(' same\n'));
    }) as unknown as typeof fetch;
    const out = await judgePair({ ...opts(fetchImpl), reasoningEffort: 'none' }, 'a "b"', 'c');
    expect(out.verdict).toBe('same');
    expect(seen).toMatchObject({
      url: 'http://x/v1/chat/completions',
      body: { model: 'judge', temperature: 0, max_tokens: 8, reasoning_effort: 'none' },
    });
    const messages = (seen as unknown as { body: { messages: { content: string }[] } }).body
      .messages;
    expect(messages[0]?.content).toBe(JUDGE_SYSTEM_PROMPT);
    expect(JSON.parse(messages[1]?.content ?? '')).toEqual(
      JSON.parse(judgeUserMessage('a "b"', 'c')),
    );
  });

  it('only a reply starting with SAME counts as same; 400 is an error without retry; 429 retries', async () => {
    const one = (r: () => Response) =>
      judgePair(
        opts(() => Promise.resolve(r())),
        'a',
        'b',
      );
    expect((await one(() => reply('DIFFERENT'))).verdict).toBe('different');
    expect((await one(() => reply('I think they are the SAME'))).verdict).toBe('different');
    expect((await one(() => new Response('', { status: 400 }))).verdict).toBe('error');
    let calls = 0;
    const flaky = (() => {
      calls++;
      return Promise.resolve(calls === 1 ? new Response('', { status: 429 }) : reply('SAME'));
    }) as typeof fetch;
    expect((await judgePair(opts(flaky), 'a', 'b')).verdict).toBe('same');
    expect(calls).toBe(2);
  });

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
      [1, 0],
      [0, 1],
    ],
    negatives: [
      [0.99, 0.14], // close to base 0: an embedding-only false hit
      [0.5, 0.87],
    ],
  };

  it('counts a query as a hit only when the judge agrees, and rejects false hits', async () => {
    const nearest = computeNearest(items, vectors);
    const asked: string[] = [];
    const fetchImpl = ((_url: string, init: RequestInit) => {
      const { cached_question: c, new_question: q } = JSON.parse(
        (JSON.parse(init.body as string) as { messages: { content: string }[] }).messages[1]
          ?.content ?? '',
      ) as { cached_question: string; new_question: string };
      asked.push(`${c}|${q}`);
      return Promise.resolve(reply(q.startsWith('neg') ? 'DIFFERENT' : 'SAME'));
    }) as unknown as typeof fetch;
    const { verdicts, latenciesMs } = await judgeCandidates(nearest, items, 0.9, opts(fetchImpl));
    expect(asked).not.toContain('base 1|neg 1');
    expect(latenciesMs.length).toBe(verdicts.size);
    const embeddingOnly = metricsAt(nearest, 0.9);
    expect(embeddingOnly.negativeHits).toBeGreaterThan(0);
    const judged = judgedMetricsAt(nearest, verdicts, 0.9);
    expect(judged).toMatchObject({
      hits: 2,
      wrongHits: 0,
      judgeCalls: 3,
      judgeSame: 2,
      judgeDifferent: 1,
      judgeErrors: 0,
    });
    expect(judged.negativeHits).toBe(0);
  });

  it('treats a missing verdict as an error and a miss', () => {
    const nearest = computeNearest(items, vectors);
    const judged = judgedMetricsAt(nearest, new Map(), 0.9);
    expect(judged.hits).toBe(0);
    expect(judged.judgeErrors).toBe(judged.judgeCalls);
  });
});
