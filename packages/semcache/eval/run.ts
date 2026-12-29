// Semantic-cache paraphrase evaluation. Self-contained: does not import from ../src.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

const evalDir = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
export const DEFAULT_MODEL = 'gemini-embedding-001';
export const DEFAULT_DIMENSIONS = 768;
export const DEFAULT_THRESHOLDS = [0.9, 0.95, 0.98];
const MAX_BATCH = 100;
const MAX_TRIES = 5;
const LATENCY_CALLS = 10;

export interface EvalItem {
  id: string;
  domain: string;
  base: string;
  paraphrase: string;
  negative: string;
}

export interface Query {
  id: string;
  kind: 'paraphrase' | 'negative';
  text: string;
  ownBase: number;
}

export interface Nearest {
  query: Query;
  baseIndex: number;
  similarity: number;
}

export interface ThresholdMetrics {
  threshold: number;
  hits: number;
  paraphraseHits: number;
  paraphraseWrongBase: number;
  negativeHits: number;
  wrongHits: number;
  hitRate: number;
  wrongHitRate: number;
  negativeFalseHitRate: number;
}

export interface WrongHit {
  threshold: number;
  kind: 'paraphrase' | 'negative';
  id: string;
  query: string;
  matchedBase: string;
  intendedBase: string;
  similarity: number;
}

const itemSchema = z.object({
  id: z.string().min(1),
  domain: z.string().min(1),
  base: z.string().min(1),
  paraphrase: z.string().min(1),
  negative: z.string().min(1),
});

export function loadDataset(path = resolve(evalDir, 'paraphrases.json')): EvalItem[] {
  return z.array(itemSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new Error('vector length mismatch');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

// Bag-of-words feature hashing with signed buckets, L2-normalised. Smoke-test only.
export function fakeEmbed(text: string, dimensions = DEFAULT_DIMENSIONS): number[] {
  const v = new Array<number>(dimensions).fill(0);
  for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const h = fnv1a(token);
    const idx = h % dimensions;
    v[idx] = (v[idx] as number) + ((h >>> 31) & 1 ? -1 : 1);
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

export function buildQueries(items: EvalItem[]): Query[] {
  const queries: Query[] = [];
  items.forEach((item, i) => {
    queries.push({ id: item.id, kind: 'paraphrase', text: item.paraphrase, ownBase: i });
    queries.push({ id: item.id, kind: 'negative', text: item.negative, ownBase: i });
  });
  return queries;
}

export function nearestBases(
  queries: Query[],
  queryVectors: number[][],
  baseVectors: number[][],
): Nearest[] {
  return queries.map((query, qi) => {
    let best = -1;
    let bestSim = -Infinity;
    baseVectors.forEach((bv, bi) => {
      const sim = cosine(queryVectors[qi] as number[], bv);
      if (sim > bestSim) {
        bestSim = sim;
        best = bi;
      }
    });
    return { query, baseIndex: best, similarity: bestSim };
  });
}

// hit rate = paraphrases hitting their own base / paraphrases
// wrong hit = negative that hits anything, or paraphrase that hits a different base
// wrong-hit rate = wrong hits / all hits
export function metricsAt(nearest: Nearest[], threshold: number): ThresholdMetrics {
  const paraphrases = nearest.filter((n) => n.query.kind === 'paraphrase');
  const negatives = nearest.filter((n) => n.query.kind === 'negative');
  const hit = (n: Nearest) => n.similarity >= threshold;
  const paraphraseHits = paraphrases.filter(
    (n) => hit(n) && n.baseIndex === n.query.ownBase,
  ).length;
  const paraphraseWrongBase = paraphrases.filter(
    (n) => hit(n) && n.baseIndex !== n.query.ownBase,
  ).length;
  const negativeHits = negatives.filter(hit).length;
  const hits = paraphraseHits + paraphraseWrongBase + negativeHits;
  const wrongHits = paraphraseWrongBase + negativeHits;
  return {
    threshold,
    hits,
    paraphraseHits,
    paraphraseWrongBase,
    negativeHits,
    wrongHits,
    hitRate: paraphrases.length === 0 ? 0 : paraphraseHits / paraphrases.length,
    wrongHitRate: hits === 0 ? 0 : wrongHits / hits,
    negativeFalseHitRate: negatives.length === 0 ? 0 : negativeHits / negatives.length,
  };
}

export function sweepThresholds(from = 0.8, to = 0.99, step = 0.01): number[] {
  const out: number[] = [];
  const n = Math.round((to - from) / step);
  for (let i = 0; i <= n; i++) out.push(Math.round((from + i * step) * 100) / 100);
  return out;
}

export function listWrongHits(
  nearest: Nearest[],
  items: EvalItem[],
  threshold: number,
): WrongHit[] {
  return nearest
    .filter(
      (n) =>
        n.similarity >= threshold &&
        (n.query.kind === 'negative' || n.baseIndex !== n.query.ownBase),
    )
    .map((n) => ({
      threshold,
      kind: n.query.kind,
      id: n.query.id,
      query: n.query.text,
      matchedBase: (items[n.baseIndex] as EvalItem).base,
      intendedBase: (items[n.query.ownBase] as EvalItem).base,
      similarity: Math.round(n.similarity * 1e4) / 1e4,
    }))
    .sort((a, b) => b.similarity - a.similarity);
}

// Nearest-rank percentile.
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] as number;
}

export interface EmbedderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  dimensions: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const embeddingsResponse = z.object({
  // Gemini's OpenAI-compatible endpoint omits `index`; fall back to response order.
  data: z.array(z.object({ index: z.number().int().optional(), embedding: z.array(z.number()) })),
});

function retryDelayMs(res: Response | null, attempt: number): number {
  const header = res?.headers.get('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.min(secs * 1000, 60_000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 60_000);
  }
  if (res?.status === 429) return 60_000; // per-minute quota (e.g. Gemini free tier): wait out the window
  return Math.min(500 * 2 ** attempt, 30_000) * (0.5 + Math.random() / 2);
}

export async function embedBatch(opts: EmbedderOptions, input: string[]): Promise<number[][]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/embeddings`;
  let lastError = 'unknown error';
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    let res: Response | null = null;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify({ model: opts.model, input, dimensions: opts.dimensions }),
      });
    } catch (err) {
      lastError = `network error: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (res?.ok) {
      const parsed = embeddingsResponse.parse(await res.json());
      if (parsed.data.length !== input.length) throw new Error('embedding count mismatch');
      return parsed.data
        .map((d, i) => ({ ...d, index: d.index ?? i }))
        .sort((a, b) => a.index - b.index)
        .map((d) => {
          if (d.embedding.length !== opts.dimensions) {
            throw new Error(`expected ${opts.dimensions} dimensions, got ${d.embedding.length}`);
          }
          return d.embedding;
        });
    }
    if (res) {
      lastError = `HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) throw new Error(`embeddings request failed: ${lastError}`);
    }
    if (attempt < MAX_TRIES - 1) await sleep(retryDelayMs(res, attempt));
  }
  throw new Error(`embeddings request failed after ${MAX_TRIES} tries: ${lastError}`);
}

export async function embedAll(opts: EmbedderOptions, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH) {
    out.push(...(await embedBatch(opts, texts.slice(i, i + MAX_BATCH))));
  }
  return out;
}

export async function measureLatency(
  opts: EmbedderOptions,
  text: string,
  calls = LATENCY_CALLS,
): Promise<{ calls: number; p50Ms: number; p95Ms: number }> {
  const samples: number[] = [];
  for (let i = 0; i < calls; i++) {
    const start = performance.now();
    await embedBatch(opts, [text]);
    samples.push(performance.now() - start);
  }
  return {
    calls,
    p50Ms: Math.round(percentile(samples, 50) * 10) / 10,
    p95Ms: Math.round(percentile(samples, 95) * 10) / 10,
  };
}

export interface EvalResult {
  thresholds: ThresholdMetrics[];
  sweep: ThresholdMetrics[];
  wrongHits: WrongHit[];
}

export function evaluate(
  items: EvalItem[],
  vectors: { bases: number[][]; paraphrases: number[][]; negatives: number[][] },
  thresholds: number[],
): EvalResult {
  const queries = buildQueries(items);
  const queryVectors = items.flatMap((_, i) => [
    vectors.paraphrases[i] as number[],
    vectors.negatives[i] as number[],
  ]);
  const nearest = nearestBases(queries, queryVectors, vectors.bases);
  return {
    thresholds: thresholds.map((t) => metricsAt(nearest, t)),
    sweep: sweepThresholds().map((t) => metricsAt(nearest, t)),
    wrongHits: thresholds.flatMap((t) => listWrongHits(nearest, items, t)),
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function formatTable(metrics: ThresholdMetrics[]): string {
  const rows = [
    '| Threshold | Hit rate | Wrong-hit rate | Negative false-hit rate | Hits | Wrong hits |',
    '|---|---|---|---|---|---|',
  ];
  for (const m of metrics) {
    rows.push(
      `| ${m.threshold.toFixed(2)} | ${pct(m.hitRate)} | ${pct(m.wrongHitRate)} | ${pct(
        m.negativeFalseHitRate,
      )} | ${m.hits} | ${m.wrongHits} |`,
    );
  }
  return rows.join('\n');
}

export function parseThresholds(raw: string): number[] {
  const values = raw.split(',').map((s) => Number(s.trim()));
  if (values.length === 0 || values.some((v) => !Number.isFinite(v) || v <= 0 || v > 1)) {
    throw new Error(`invalid --thresholds "${raw}" (comma-separated numbers in (0, 1])`);
  }
  return values;
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      embedder: { type: 'string', default: 'gemini' },
      'base-url': { type: 'string' },
      model: { type: 'string', default: DEFAULT_MODEL },
      dimensions: { type: 'string', default: String(DEFAULT_DIMENSIONS) },
      out: { type: 'string' },
      thresholds: { type: 'string', default: DEFAULT_THRESHOLDS.join(',') },
    },
  });
  if (values.embedder !== 'gemini' && values.embedder !== 'fake') {
    throw new Error('--embedder must be "gemini" or "fake"');
  }
  const dimensions = Number(values.dimensions);
  if (!Number.isInteger(dimensions) || dimensions <= 0) throw new Error('invalid --dimensions');
  const thresholds = parseThresholds(values.thresholds);
  const isFake = values.embedder === 'fake';
  const model = isFake ? 'fake-bow' : values.model;
  const baseUrl = values['base-url'] ?? DEFAULT_BASE_URL;
  const out = resolve(
    values.out ?? resolve(evalDir, 'results', `${model.replace(/[^\w.-]+/g, '_')}.json`),
  );

  const items = loadDataset();
  const texts = [
    ...items.map((i) => i.base),
    ...items.map((i) => i.paraphrase),
    ...items.map((i) => i.negative),
  ];
  const n = items.length;

  let all: number[][];
  let latency: { calls: number; p50Ms: number; p95Ms: number } | null = null;
  if (isFake) {
    all = texts.map((t) => fakeEmbed(t, dimensions));
  } else {
    const customEndpoint = baseUrl !== DEFAULT_BASE_URL;
    const apiKey = customEndpoint
      ? process.env.EVAL_API_KEY
      : (process.env.GEMINI_API_KEY ?? process.env.EVAL_API_KEY);
    if (!apiKey) {
      throw new Error(
        customEndpoint
          ? 'EVAL_API_KEY is not set (required for a custom --base-url)'
          : 'GEMINI_API_KEY is not set (or use --embedder fake for a smoke run)',
      );
    }
    const opts: EmbedderOptions = { baseUrl, apiKey, model, dimensions };
    all = await embedAll(opts, texts);
    // Start latency samples in a fresh quota window so no sample includes a 429 back-off.
    console.error(
      'Embedded all texts; waiting 60 s for a fresh quota window before latency samples…',
    );
    await new Promise((r) => setTimeout(r, 60_000));
    latency = await measureLatency(opts, items[0]?.paraphrase ?? 'hello');
  }

  const result = evaluate(
    items,
    { bases: all.slice(0, n), paraphrases: all.slice(n, 2 * n), negatives: all.slice(2 * n) },
    thresholds,
  );

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        embedder: values.embedder,
        model,
        dimensions,
        baseUrl: isFake ? null : baseUrl,
        items: n,
        queries: 2 * n,
        thresholds: result.thresholds,
        sweep: result.sweep,
        wrongHits: result.wrongHits,
        latency,
      },
      null,
      2,
    )}\n`,
  );

  console.log(`Embedder: ${values.embedder} (${model}, ${dimensions} dims), ${n} items\n`);
  console.log(formatTable(result.thresholds));
  if (latency) {
    console.log(
      `\nSingle-call latency over ${latency.calls} calls: p50 ${latency.p50Ms} ms, p95 ${latency.p95Ms} ms`,
    );
  }
  console.log(`\nWrote ${out}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
