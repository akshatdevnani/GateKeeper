# @gatekeeper/semcache

Exact (Redis) and semantic (pgvector) response cache for OpenAI-style chat completions. Internal workspace package, no imports from `apps/`. It is pure building blocks: the gateway decides when to call them.

## API

```ts
import {
  cacheKey, contextHash, semanticInput, eligibility,
  entryFromCompletion, createStreamAccumulator,
  toCompletion, toChunks,
  ExactCache, SemanticCache, cosine,
} from '@gatekeeper/semcache';

const elig = eligibility(body, { tenantExact, tenantSemantic, noStore, piiDetected, maxTemperature: 0.2 });
// -> { exact, semantic, reason }  (reason: 'eligible' or the first rule that excluded a cache)

const hash = cacheKey({ tenantId, model: publicModelId, body });   // body has the effective max_tokens
const exact = new ExactCache(redis, { ttlSeconds: 86_400, maxBytes: 65_536 });
const hit = await exact.get(tenantId, hash);                        // CacheEntry | null, never throws
await exact.set(tenantId, hash, entry);                             // boolean, never throws

const semantic = new SemanticCache(pgPool, { ttlSeconds: 604_800, efSearch: 100 });
const text = semanticInput(body);                                   // the only text that is embedded
const found = await semantic.lookup({
  tenantId, model: publicModelId, contextHash: contextHash(body),
  embeddingModel, embedding, threshold: 0.95,
});                                                                  // { id, similarity, entry } | null
const near = await semantic.nearest({ /* same input as lookup */ });
// -> { id, similarity, entry | null, aboveThreshold, promptText | null } | null: the nearest row even below the
//    threshold (entry is read only when it passes), so a miss can report how close it was (ADR-047).
//    promptText is the stored question (null for rows written before migration 0006), which the gateway
//    hands to an LLM judge before serving a candidate (ADR-048)
await semantic.insert({ tenantId, model, contextHash, embeddingModel, embedding, entry, promptText: text });
await semantic.recordHit(found.id);
await semantic.purgeExpired(1000);                                   // number deleted

const entry = entryFromCompletion(completion, { provider, publicModel });   // null when not cacheable
const acc = createStreamAccumulator(); chunks.forEach((c) => acc.push(c)); acc.toEntry({ provider, publicModel });
toCompletion(entry, { id, created });                                // chat.completion JSON
toChunks(entry, { id, created, includeUsage });                      // chunk objects; the caller frames SSE + [DONE]
```

`ExactCache` takes any object with `get(key)` and `set(key, value, 'EX', seconds)` (ioredis fits). `SemanticCache` takes any `pg.Pool`-like with `query()` and `connect()`.

## Key rules

- **Exact key** = SHA-256 hex of the canonical JSON (sorted keys) of the body **minus** `model, stream, stream_options, user, metadata, store, service_tier`, plus `{ tenantId, model }` where `model` is the resolved public model id. The Redis key is `gk:{t:<tenant>}:c:<sha256>`, so entries never cross tenants.
- Messages are normalised only by turning a content array with exactly **one** plain text part into the string. Multi-part arrays keep their part boundaries, because PII masking scans each part separately (joining parts would let two requests with different placeholder maps share a key). No trimming or lowercasing.
- The body passed in must already contain the effective `max_tokens` (plan default applied).
- **Context hash** = the same canonicalisation of the body without the user message (system/developer prompt, sampling params, `response_format`, `max_tokens`) and without `model` (it is its own column).
- Embedding dimension is fixed at **768** (ADR-011). Other lengths throw `RangeError`.
- No prompt text is stored in Postgres: a row is the embedding plus the response entry.

## Eligibility

| Condition | Exact | Semantic | `reason` |
| --- | --- | --- | --- |
| `no-store` request header | no | no | `no-store` |
| `temperature` missing or > `maxTemperature` (default 0.2) | no | no | `temperature` |
| `tools`, `functions`, `tool_choice`, `function_call` | no | no | `tools` |
| `logprobs: true` or `top_logprobs` | no | no | `logprobs` |
| `n` > 1 | no | no | `n` |
| Tenant exact off | no | unaffected | `tenant-exact-off` |
| Tenant semantic off | unaffected | no | `tenant-semantic-off` |
| PII detected (ADR-012) | yes | no | `pii` |
| Not `[system/developer?] + one user message`, multi-part user text, any non-text content part, or a message with fields beyond `role`/`content` (e.g. `name`) | yes | no | `not-single-turn` |

Responses are cacheable only when: exactly one choice, `finish_reason === 'stop'`, non-empty string content, no tool calls / function call / refusal, and usage present. Reasoning text is not stored.

## The HNSW filter pitfall

An HNSW index returns the `ef_search` nearest rows of the **whole table**, and `WHERE tenant_id = …` is applied afterwards. If another tenant has many rows nearer to the query, this tenant's matching row is never among the candidates and the lookup wrongly misses (a silent hit-rate loss, never a leak).

Handled by running each lookup in a transaction with `SET LOCAL hnsw.iterative_scan = relaxed_order` and `SET LOCAL hnsw.ef_search = 100` (pgvector ≥ 0.8). With iterative scan the index keeps scanning until enough rows pass the filters (bounded by `hnsw.max_scan_tuples`, default 20 000). `relaxed_order` can return slightly out-of-order results, so candidates sit in a `MATERIALIZED` CTE (`LIMIT 10`) and are re-sorted exactly before taking the nearest. `SET LOCAL` ends with the transaction, so nothing leaks into the pool. The integration test inserts 300 nearer rows for tenant B and checks tenant A still finds its single match; it fails if iterative scan is turned off.

## Limitations

- Needs pgvector ≥ 0.8 (`hnsw.iterative_scan`). Older versions would miss as described above.
- Beyond `max_scan_tuples` (20 000 rows scanned) a very sparse tenant can still miss; fine for this project's scale.
- Only single-turn text requests use the semantic cache; multi-turn needs the whole conversation embedded.
- Identical concurrent misses are not de-duplicated (no singleflight).
- Entries are served as one content chunk when replaying a stream: no original chunk timing.
- `lookup`/`insert` throw on database errors; the gateway must treat them as a miss. `ExactCache` swallows Redis errors itself.
- Similarity threshold trade-offs (hit rate vs wrong-hit rate) are measured in `eval/`.

## Tests

`pnpm exec vitest run packages/semcache/src`. Integration tests use Redis DB 15 (`TEST_REDIS_URL`, default `redis://127.0.0.1:16379/15`) and a throwaway `gk_test_semcache_*` database on `TEST_DATABASE_URL`; they are skipped with a warning when a service is unreachable.
