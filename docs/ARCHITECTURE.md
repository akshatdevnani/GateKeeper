# Architecture

Style: **modular monolith.** One deployable gateway (run as N identical, stateless replicas) built from independent packages. Shared state lives only in Redis (live counters, exact cache) and Postgres (source of truth, semantic cache). Rationale: [ADR-001](DESIGN_DECISIONS.md#adr-001-modular-monolith).

## 1. System view
```mermaid
flowchart LR
  subgraph Clients
    A[Tenant apps<br/>openai SDK]
    D[Dashboard + Playground<br/>React on Vercel]
  end
  subgraph GW["Gateway replicas (Fastify)"]
    direction TB
    AU[Auth] --> LM[Limits + budget] --> GI[Input guardrails] --> CA[Cache] --> RT[Router] --> PR[Provider client<br/>retry · breaker · fallback] --> GO[Output guardrails] --> UL[Usage writer]
  end
  A -->|Bearer gk_…| AU
  D -->|Vercel rewrite /api/* · OAuth session| GW
  LM <--> R[(Redis)]
  CA <--> R
  CA <--> PG[(Postgres + pgvector)]
  AU <--> PG
  UL --> PG
  CA -.embed.-> E[Gemini embeddings]
  PR --> O[Groq · Gemini · Ollama]
  PR --> M[mock-provider]
  PR -.fixtures only.-> AN[Anthropic]
```

## 2. Request pipeline
Each request gets a `RequestContext` (ids, tenant, key, timings, masked messages + placeholder map, cache decision, route plan, usage, `trace[]`). Stages are plain async functions run in a fixed order; a stage can **short-circuit** (401, 429, 400, cache hit), which jumps straight to the response and logging. Every stage appends `{stage, decision, ms}` to `trace[]`, which feeds `x-gatekeeper-trace` and the playground.

1. **Auth** — hash the bearer key, look it up in an in-process LRU (30 s TTL), fall back to Postgres. `401` on failure.
2. **Limits** — one Redis Lua script: token-bucket refill/check/decrement **and** budget reservation, using Redis `TIME`. `429` on failure.
3. **Input guardrails** — mask PII/secrets with placeholders; injection score; `400` above threshold.
4. **Cache** — exact (Redis) then semantic (pgvector) if eligible. Hit → respond at $0 (SSE replay if streaming).
5. **Route** — resolve alias → ordered candidate list filtered by capability and plan.
6. **Provider** — call with deadline; on retryable failure retry/backoff, update breaker, try next candidate. **No fallback after the first byte is sent.**
7. **Output guardrails** — restore placeholders (rolling buffer for streams), re-check leaks, validate `response_format` (non-stream).
8. **After response (off the hot path)** — reconcile budget, write cache entry, enqueue usage row, end span.

## 3. Components
| Component | Responsible for | Not responsible for |
|---|---|---|
| `apps/gateway` | HTTP, config validation, pipeline wiring, admin API, OAuth, usage writer, headers/trace | Provider protocol details |
| `apps/mock-provider` | Deterministic OpenAI-compatible server: latency, errors, timeouts, slow streams, missing usage | — |
| `apps/dashboard` | Charts, public demo view, admin view, playground UI | Holding secrets |
| `packages/sse-proxy` | Robust SSE parsing (split lines, UTF-8 boundaries), backpressure, two-way abort, "first byte sent" flag | OpenAI/Anthropic semantics |
| `packages/providers` | Adapter interface, OpenAI-compatible + Anthropic translation, typed `ProviderError`, retry, circuit breaker, fallback executor | Limits, caching, accounting |
| `packages/ratelimit` | Lua scripts (token bucket, sliding window, budget reserve/reconcile) + typed wrapper | HTTP |
| `packages/semcache` | Cache-key canonicalisation, eligibility, exact store, pgvector store/query | Choosing the embedding provider (injected) |
| `packages/pii-scrub` | Detectors, reversible placeholders, streaming restorer | Injection scoring |
| Redis | Buckets, monthly spend/reserved counters, exact cache | Source of truth for money |
| Postgres | Tenants, keys, prices, usage, semantic cache | Hot-path counters |

Packages never import from `apps/`.

## 4. Streaming flow
```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant R as Redis
  participant A as Provider A
  participant B as Provider B
  participant DB as Postgres
  C->>G: POST /v1/chat/completions stream:true
  G->>R: EVALSHA limit + reserve
  G->>G: mask PII · injection score
  G->>R: GET exact cache
  alt hit
    G-->>C: replay SSE + [DONE]
  else miss
    G->>A: stream (AbortSignal, deadline)
    A--xG: 503 before first byte
    G->>B: stream (fallback)
    B-->>G: chunk 1
    G-->>C: headers + chunk 1 (no fallback from here on)
    B-->>G: … usage chunk
    G-->>C: restored chunks … [DONE]
  end
  G->>R: reconcile
  G->>DB: batched usage insert
  Note over C,G: Client disconnect → abort upstream, log partial usage
```
Headers such as `x-gatekeeper-provider` are sent with the first byte, which is safe because fallback can't happen after it. Final stream timings can't be added as headers afterwards; they're recorded in the usage row.

## 5. Degraded modes
| Dependency down | Behaviour |
|---|---|
| Redis | **Hybrid** ([ADR-009](DESIGN_DECISIONS.md#adr-009-hybrid-behaviour-when-redis-is-down)): per-replica in-memory bucket at `rpm / replicas`; budget from last-known spend + local in-flight; cache skipped; warn + metric; reconcile deltas replayed later. |
| Postgres | Auth LRU keeps serving known keys; usage queue buffers (bounded) then drops oldest with a metric; `/readyz` fails at boot only. |
| One provider | Breaker opens; traffic goes to fallback candidates. |
| All providers | Fast `503` while breakers are open. |
| Embedding API | 80 ms timeout → skip semantic lookup. |

## 6. Cross-cutting concerns
**Scalability:** scale on concurrent connections (SSE is long-lived), with a per-key concurrent-stream cap. Redis is the shared hot spot (one Lua call + one GET per request). Usage dashboards read rollups before raw partitions.

**Security:** keys stored as SHA-256 + 8-char prefix; admin token never reaches a browser (dashboard uses GitHub OAuth session via same-origin Vercel rewrite); pino redaction of auth headers; tenant id in every cache key and semantic query; fault-injection header honoured only for `debug_trace` keys; body-size, message-count and `max_tokens` caps; CORS closed except `/playground/*` and `/public/*`; playground keeps the demo key server-side behind Turnstile + per-IP limits.

**Performance (p95 15 ms budget):** auth LRU ≈ 0 ms · Lua 1–3 ms · PII scan 0.5–3 ms · exact cache 1–2 ms · JSON 1–3 ms. Keep-alive connection pools per provider (`undici`). Parse the body once. Semantic lookup (embedding call) is measured and reported separately.

## 6a. Deployment (Ship #1, [ADR-028](DESIGN_DECISIONS.md))
One Render free web service (`render.yaml`, region virginia, Docker, final Dockerfile stage `gateway`) talks to Neon Postgres (AWS us-east-1) over its direct connection with verified TLS, and to Groq. Render injects `PORT`; the image sets `HOST=0.0.0.0`. Migrations run at boot. Redis (Upstash) arrives with Week 2. The admin API is disabled; keys are minted locally with `pnpm admin` against Neon.

## 7. Edge cases and failure scenarios
**Streaming:** SSE events and multi-byte UTF-8 split across TCP chunks · upstream error after 200 (no fallback; send error event, log `partial`) · missing usage chunk (estimate + flag) · client abort before/after first byte · slow client (respect `drain`, cap buffer) · upstream stall (idle timeout separate from deadline) · tool-call argument deltas · PII placeholder split across chunks.

**Money:** missing `max_tokens` (plan default is reserved **and** sent upstream) · budget crossed while in flight (allowed; next request blocked) · Redis counter lost (rebuild from `SUM(usage)` with `SET NX`) · unknown model price (fail at boot) · reservation in one month, reconcile in the next (use the reserved month).

**Cache:** stampede on identical misses (optional singleflight) · PII present (exact key from raw prompt, masked response stored, no semantic) · non-deterministic params bypass · stream hit replayed with a $0 usage chunk.

**Providers:** unsupported params stripped per capability table · `400` never retried or failed over · `Retry-After` beyond deadline → next candidate · all breakers open → fast `503` · fallback model has a smaller context window → capability check.

**Ops:** SIGTERM → stop accepting, let streams finish (bounded), flush usage queue · clock skew irrelevant to limits (Redis `TIME`).
