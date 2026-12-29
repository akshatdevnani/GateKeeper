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
`--dimensions` (768), `--out` (default `eval/results/<model>.json`), `--thresholds` (`0.90,0.95,0.98`).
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
the failure-analysis section) and `latency`. Raise the threshold to trade hit rate for fewer wrong
hits; pick the point where wrong-hit rate is acceptable and report both. Report weak numbers too.
The latency feeds the embed timeout (ADR-041, 1000 ms): a p95 above it means lookups will often be
skipped. Results are generated files; the fake embedder (bag-of-words hashing) rarely matches true
paraphrases, so its output only proves the pipeline works.
