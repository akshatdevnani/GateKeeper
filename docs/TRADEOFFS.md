# Trade-offs

Summary of what each decision buys and what it costs. Full reasoning and rejected alternatives are in [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md).

## Decision matrix
| Decision | Benefit | Disadvantage | ADR |
|---|---|---|---|
| Modular monolith | No network hops between stages; one deploy | Module boundaries are self-enforced | 001 |
| Node.js + TS | Fluency; official SDK as test oracle | CPU work shares the event loop | 002 |
| Fastify | Low overhead, pino, plugins | SSE routes bypass most of it | 003 |
| Shallow zod on chat | Low CPU; forward-compatible with new OpenAI fields | Adapters must strip unknown params | 004 |
| Postgres + pgvector | One DB for everything; SQL analytics | Filtered HNSW pitfalls; slower analytics at scale | 005 |
| Plain SQL, no ORM | Full control; learning | Hand-maintained row types | 006 |
| One Lua script for limit + budget | Atomic across replicas, one RTT | Pessimistic reservations | 007 |
| Micro-dollars + snapshots | Exact money; stable history | Rounding rule to define | 008 |
| Hybrid Redis-down mode | Gateway stays up | Limits approximate during outage; extra code paths | 009 |
| Monthly partitions | Cheap retention; learning | Unique keys must include `ts`; partition upkeep | 010 |
| One hosted embedding model | Measurements transfer to prod | External call on hot path; dev needs a key | 011 |
| Caches on by default | Maximum savings and demo impact | Wrong-hit risk for personalised apps | 012 |
| Exact key from the raw request + masking mode; missing temperature = bypass | No cross-tenant or cross-policy leaks; only deterministic requests are cached | Fewer hits (callers that omit `temperature` never hit); a PII prompt's key still needs the raw text hashed | 034 |
| Semantic cache: HNSW + filters + exact re-sort, 0.95 candidate threshold, native `SEMANTIC_SIMILARITY` embeddings, then an LLM judge (Groq qwen3.8-27b), 1000 ms embed / 1500 ms judge / 100 ms lookup | Embeddings give recall, the judge gives precision: 81% hit rate with 0 wrong hits in the eval (embeddings alone: 10 wrong hits at 0.95; old setup 11% hit); misses explain themselves in the trace (nearest similarity, verdict) | ~430 ms embed plus ~150 ms (p50) judge per candidate; the judge is a dependency (failure = miss) with a free-tier cap of 100 requests/day/model; stores `prompt_text` (PII-free by construction); an LLM can still be wrong on unseen pairs; the overhead metric includes embed and judge time | 035, 041, 047, 048 |
| Per-request reversible placeholders | The provider never sees the PII; the client still gets a natural answer | No names or addresses; Luhn-valid IDs and 10-digit numbers may be over-masked; live streams restore as plain text | 036 |
| Heuristic injection scoring (threshold 0.8) | Linear time, no extra call, explainable | 89.4% detection, 2.1% false positives on the corpus; mild jailbreaks slip through | 037 |
| `response_format` validated with `@cfworker/json-schema` | No generated code from tenant schemas | 502 on violation with tokens still billed; no repair or retry | 038 |
| Every cache error is a miss | A cache outage never fails a request | Lost savings during outages; background stores are best effort | 039 |
| A hit costs $0 but takes a rate-limit token | Limits protect the gateway, not just the provider | A cache-heavy client still hits its rpm | 040 |
| Per-replica breaker | Simple, zero-latency | Replicas learn independently | 013 |
| Async usage writer | Off the hot path | ≤ ~1 s of rows lost on crash | 014 |
| Auth LRU 30 s | Near-zero auth cost | ≤ 30 s revocation delay | 015 |
| GitHub OAuth | No secrets in browser; no password storage | Setup per environment; rewrite needed | 016 |
| Free tiers, one region | $0; low RTT | Cold starts; 3 replicas only proven locally | 017 |
| Anthropic fixture-only | $0 | Translation never exercised live | 018 |
| Default `max_tokens` | Bounded reservations | Behaviour differs from raw OpenAI | 019 |
| Translation at the adapter boundary | Pipeline sees one format; TTFT kept | Anthropic streams are re-serialised; unsupported params dropped | 029 |
| Pre-commit stream buffering (64 KiB cap, role-only chunks don't commit) | Fallback stays safe for streams | First visible event gates the first byte; a bounded buffer; oversize fails non-retryably | 030 |
| Retries 2 + breaker + fallback with concrete parameters | Rides out transient and provider failures | Up to 4 × 3 calls per request; stacks with SDK retries; breaker per replica | 030 |
| Explicit-model fallback on by default | Pinned models survive outages | A request may be served by another model (opt-out header) and reserves the max over candidates | 031 |
| Strict `gk/smart` | Predictable quality on plans with large models | Never uses a cheaper small model when a large one exists | 031 |
| Per-replica latency EWMA for `gk/fast` | No shared state on the routing path | Replicas can disagree; cold start has no data (falls back to price) | 031 |
| Reserve = max cost over candidates | A fallback can never overspend the reservation | Over-reserves, so budget denials come slightly early near the limit | 033 |
| Fixed-point integer tokens (60000 per token) | Exact refill, no float drift, Lua and local agree | Bounds on rpm, burst and cost; harder to read | 033 |
| Fail-closed on ambiguous Redis timeouts | Never silently under-counts money | Possible over-count until the next rebuild; no reservation ids | 033 |
| Recovery drains the replay queue before going healthy | No admits against a counter missing own spend | Slightly longer degraded period | 033 |
| No cross-model embedding fallback | Vector spaces are never mixed | An embedding-provider outage is visible to the client | 032 |
| `gk/auto`: a weighted heuristic score, threshold 0.5 | ~0 ms, deterministic, free, explainable in the trace | Misjudges prompts it has no signal for; no feedback loop | 042 |
| Trace as a response header on `debug_trace` keys; fault header skips the provider and the breaker | Playground and tests see real decisions with no extra call or storage; the demo outage cannot poison real breaker state | 4 KB cap (tail dropped); stream traces end at the commit; the demo outage is simulated, not a real provider failure | 043 |
| Hand-rolled GitHub OAuth + stateless HMAC cookie | No dependency, no session table, same pattern for three cookies | No server-side revocation (rotate the secret); small amount of security code to own | 044 |
| Stats as SQL over `usage`, no rollups | One source of truth, always exact | Each request scans up to 92 days; public views need a 30 s cache | 045 |
| Playground: server-side demo key + Turnstile + session cookie + per-session fixed window | Real pipeline on show, key never in the browser, bounded abuse, independent of the proxy chain | Fixed window admits up to 2× across a boundary; several captcha solves give several sessions; a captcha dependency | 046 |
| Demo tenant: $5/month budget, both tiers, `max_tokens` ≤ 1024 | Scenarios (cache, routing, fallback) all work | A determined visitor can use the month's budget; it then returns 429 `budget_exceeded` until the 1st | 046 |

(ADR-013 and ADR-009 are made concrete by 030 and 033; the table rows above stay valid.)

## Cross-cutting tensions
- **Latency vs safety.** Every guardrail and cache lookup adds to overhead. Rule: anything slow gets a timeout and a skip path, and is measured separately.
- **Availability vs cost control.** Hybrid Redis mode and fallbacks favour availability; reservations and budget blocks favour cost. Money limits never fail open entirely.
- **Hit rate vs correctness.** Lower similarity thresholds save more and are wrong more often. Report both numbers.
- **Simplicity vs learning goals.** Partitioning, a hand-written breaker and the Anthropic translation are partly chosen to learn; each has a cut-line position if time runs short.
- **Showable vs safe.** The playground has to run the real pipeline on a real key in public. Every shortcut that would make it easier (browser-held key, open CORS, trusting any forwarded IP) is refused; the cost is more moving parts (Turnstile, cookies, proxy hops).
