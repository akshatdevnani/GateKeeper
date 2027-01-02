# Semantic-cache paraphrase evaluation

Measures how well an embedding model separates "same question, different words" (should hit the
cache) from "similar words, different answer" (must miss). Self-contained: it does not import from
`../src`.

## Dataset

`paraphrases.json` holds 100 items `{ id, domain, base, paraphrase, negative }` over 10 domains
(programming, maths, geography, science, cooking, finance, health, travel, history, language).

- `paraphrase`: same intent and answer as `base`, different wording. About a third are heavy rewordings.
- `negative`: lexically close to `base` but with a different correct answer (swapped entity, unit,
  number, time period, tense...). About a third differ by a single word.

Cache = the 100 bases. Queries = 100 paraphrases + 100 negatives (200 total). Each query takes its
nearest base by cosine similarity; it is a **hit** when similarity >= threshold.

## Run

```
pnpm eval:semcache                         # Gemini gemini-embedding-001, 768 dims (needs GEMINI_API_KEY)
pnpm eval:semcache --embedder fake         # offline smoke run, no key (numbers are NOT meaningful)
node --env-file-if-exists=.env packages/semcache/eval/run.ts --thresholds 0.9,0.95
```

Flags: `--embedder gemini|fake`, `--base-url` (OpenAI-compatible, default Gemini), `--model`,
`--dimensions` (768), `--out` (default `eval/results/<model>.json`), `--thresholds` (`0.90,0.95,0.98`),
`--task-type <TYPE>` (e.g. `SEMANTIC_SIMILARITY`, ADR-047). `--task-type` switches to the native Gemini
`batchEmbedContents` API (at most 100 requests per call; the OpenAI-compatible endpoint cannot pass a
task type), and the default output becomes `results/<model>-<tasktype lowercased>.json`. Example:
`pnpm eval:semcache -- --task-type SEMANTIC_SIMILARITY --thresholds '0.90,0.92,0.94,0.95,0.96,0.97,0.98'`.
Judge stage (ADR-048): `--judge-model <id>` (e.g. `qwen/qwen3.8-27b`) plus `--judge-base-url` (default Groq's
OpenAI-compatible endpoint, key `GROQ_API_KEY` or `EVAL_JUDGE_API_KEY`), `--judge-interval-ms` (pacing),
`--judge-max-tokens` (8), `--judge-reasoning-effort` (`none` for qwen, `low` for gpt-oss) and `--vectors-cache <file>`
(reuse embeddings, avoiding re-embedding; `eval/.cache/` is git-ignored). Every query whose nearest base scores at or
above a threshold is judged once per (base, query) pair; the report adds hit, wrong-hit and negative false-hit rates
**after the judge**, judge p50/p95 latency, errors and calls per threshold. Groq's free tier allows 100 requests per
day per model, so judge only the thresholds you need. Example:
`pnpm eval:semcache -- --task-type SEMANTIC_SIMILARITY --thresholds '0.95,0.97' --judge-model qwen/qwen3.8-27b --judge-reasoning-effort none`.
Key: `GEMINI_API_KEY`, or `EVAL_API_KEY` (the only key used for a custom `--base-url`, so the Gemini
key is never sent elsewhere). The key is never printed. 429/5xx are retried up to 5 tries, honouring
`Retry-After`.

Test (no network): `run.test.ts` runs with plain `pnpm test`, because the root vitest config includes
`packages/*/eval/**/*.test.ts` as well as `packages/*/src/**`.

## Metrics

| Metric | Definition |
|---|---|
| Hit rate | paraphrases whose nearest base is their own and >= threshold, / 100 |
| Wrong hit | a negative that hits any base, or a paraphrase that hits a different base |
| Wrong-hit rate | wrong hits / all hits (the user-visible "wrong answer served" rate) |
| Negative false-hit rate | negatives that hit / 100 |
| Latency | single-call embedding latency, p50/p95 over 10 sequential calls (gemini only) |

## Reading results

`results/<model>.json` contains `thresholds` (requested), `sweep` (0.80..0.99 step 0.01, for the
hit-rate vs wrong-hit-rate curve), `wrongHits` (query, matched base, intended base, similarity; for
the failure-analysis section), `extremes` (lowest own-base paraphrase similarity, highest negative
similarity, highest wrong-base paraphrase similarity: use them to see whether any threshold can
reach zero wrong hits), `taskType` and `latency`. Raise the threshold to trade hit rate for fewer wrong
hits; pick the point where wrong-hit rate is acceptable and report both. Report weak numbers too.
The latency feeds the embed timeout (ADR-041, 1000 ms): a p95 above it means lookups will often be
skipped. Results are generated files; the fake embedder (bag-of-words hashing) rarely matches true
paraphrases, so its output only proves the pipeline works.
