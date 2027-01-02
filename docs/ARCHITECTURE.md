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
  CA -.embed (native embedContent).-> E[Gemini embeddings]
  PR --> O[Groq · Gemini · Ollama]
  PR --> M[mock-provider]
  PR -.fixtures only.-> AN[Anthropic]
```

## 2. Request pipeline
Each request gets a `RequestContext` (ids, tenant, key, timings, masked messages + placeholder map, cache decision, route plan, usage, `trace[]`). Stages are plain async functions run in a fixed order; a stage can **short-circuit** (401, 429, 400, cache hit), which jumps straight to the response and logging. For `debug_trace` keys only, every stage appends `{s, ms, d}` to a trace (`trace.ts`; a shared no-op for every other key), which becomes the `x-gatekeeper-trace` header and drives the playground ([ADR-043](DESIGN_DECISIONS.md)).

1. **Auth** — hash the bearer key, look it up in an in-process LRU (30 s TTL), fall back to Postgres. `401` on failure.
2. **Limits** *(implemented, [ADR-033](DESIGN_DECISIONS.md))* — one Redis Lua script (`admit.lua`): token-bucket refill/check/decrement **and** budget reservation, using Redis `TIME`, validate-then-write so a denial changes nothing. `429` (`rate_limit_exceeded` or `budget_exceeded`) with `retry-after` and `x-ratelimit-*`. The reserve is the max cost over all route candidates. Without Redis, a per-replica local bucket takes over.
3. **Input guardrails** *(implemented, [ADR-036](DESIGN_DECISIONS.md), [ADR-037](DESIGN_DECISIONS.md))* — mask PII/secrets with per-request placeholders (detection always runs, even with `PII_MASKING=off`), then score injection on the raw prompt; `400 policy_violation` at or above `INJECTION_THRESHOLD` when `INJECTION_ACTION=block`. Runs after admission, so a blocked request holds no reservation.
4. **Cache** *(implemented, [ADR-034](DESIGN_DECISIONS.md), [ADR-035](DESIGN_DECISIONS.md), [ADR-039](DESIGN_DECISIONS.md))* — exact (Redis; key from the **raw** request, tenant, resolved model and masking mode) then semantic (pgvector; embed ≤ 1000 ms, lookup ≤ 100 ms) if eligible. The Gemini embedder calls the native `embedContent` with `taskType: SEMANTIC_SIMILARITY` and the model id `gemini/gemini-embedding-001#semantic_similarity`; the nearest row's similarity is read even below the threshold ([ADR-047](DESIGN_DECISIONS.md)). The stage returns a semantic outcome (`hit|miss|skipped|bypass` + `reason`) that the trace reports. Hit → respond at $0 (JSON, or SSE replay if streaming); header `x-gatekeeper-cache: hit|semantic`. Any cache error is a miss ([ADR-039](DESIGN_DECISIONS.md)). A semantic candidate (similarity ≥ `SEMCACHE_THRESHOLD`, 0.95) is served only after an LLM judge (default Groq `qwen/qwen3.8-27b`, an internal call: no usage row, no rate-limit token) answers `SAME` for the stored `prompt_text` and the new question; `DIFFERENT`, garbage, error, timeout, a row without `prompt_text` or no configured judge is a miss with a trace reason and `verifier` / `verifier_ms` ([ADR-048](DESIGN_DECISIONS.md)). A hit still consumes a rate-limit token ([ADR-040](DESIGN_DECISIONS.md)).
5. **Route** *(implemented, [ADR-031](DESIGN_DECISIONS.md))* — plan → allowed tiers; alias (`gk/cheap`, `gk/fast`, `gk/smart`, and `gk/auto`: a prompt-complexity score picks the tier, [ADR-042](DESIGN_DECISIONS.md)) or explicit model → ordered candidate list (max 4) filtered by capability, tier and plan. Explicit models get same-tier substitutes on other providers unless `x-gatekeeper-fallback: off`.
6. **Provider** *(implemented, [ADR-030](DESIGN_DECISIONS.md))* — per candidate: up to 3 calls with full-jitter backoff inside a 60 s start deadline; each call takes a fresh breaker permit; a retryable or fallback-eligible failure moves on. For streams the attempt includes reading to the first client-visible event, so **no fallback after the first byte is sent** and role-only chunks don't count as output.
7. **Output guardrails** *(implemented)* — restore placeholders (per-field stream restorers holding back only a possible partial placeholder; JSON-safe restore for structured output), warn-log PII the session did not issue, validate `response_format` on non-stream responses (`502 response_format_violation`, [ADR-038](DESIGN_DECISIONS.md)).
8. **After response (off the hot path)** — reconcile budget *(implemented: order-independent settlement from the usage emit)*, write cache entries (background; only `stop`, single-choice, no tools, no raw PII, valid `response_format`), enqueue usage row, end span.

## 3. Components
| Component | Responsible for | Not responsible for |
|---|---|---|
| `apps/gateway` | HTTP, config validation, pipeline wiring, admin API, OAuth, usage writer, headers/trace | Provider protocol details |
| `apps/mock-provider` | Deterministic OpenAI-compatible server: latency, errors, timeouts, slow streams, missing usage | — |
| `apps/dashboard` | Charts, public demo view, admin pages (requests, tenants and keys), health page, playground UI (React + Vite; built locally, deploy pending) | Holding secrets: it has no API key, only cookies |
| `packages/sse-proxy` | Robust SSE parsing (split lines, UTF-8 boundaries), backpressure, two-way abort, "first byte sent" flag | OpenAI/Anthropic semantics |
| `packages/providers` | Adapter interface (`chat`, `embeddings`), OpenAI-compatible client and Anthropic translation ([ADR-029](DESIGN_DECISIONS.md)), typed `UpstreamError`, `withRetries`, per-provider `CircuitBreaker` | Limits, caching, accounting, choosing candidates |
| `packages/ratelimit` | Lua scripts (`admit`, `reconcile`, sliding window), typed Redis wrapper, `LocalBucket` (same fixed-point maths) | HTTP |
| `packages/semcache` | Cache-key canonicalisation, eligibility, cache entries and replay builders, `ExactCache` (Redis), `SemanticCache` (pgvector) | Choosing the embedding provider (injected) |
| `packages/pii-scrub` | Detectors, reversible placeholders, streaming restorer | Injection scoring |
| Redis | Buckets, monthly spend counters, exact cache | Source of truth for money |
| Postgres | Tenants, keys, prices, usage, semantic cache | Hot-path counters |

The gateway wires these in `apps/gateway`: `plans.ts` / `models.ts` / `routing.ts` / `latency.ts` (routing policy and per-replica EWMA), `routes/upstream.ts` (`runCandidates`: retries, breaker permits, fallback loop), `routes/chat-attempt.ts` (one attempt incl. the pre-commit stream), `routes/admission.ts` and `limits/limits.ts` (Redis, local and degraded limiter), `guardrails/` (`input.ts` PII mask + injection, `injection.ts`, `output.ts` restore and stream rewriter, `response-format.ts`, `cache-gate.ts` what may be stored or served), `cache/` (`stage.ts` the cache stage, `setup.ts` wiring and daily purge, `embedder.ts`) and `routes/chat-replay.ts` (JSON/SSE replay of a hit). Week 4 adds `trace.ts` (trace contract and header), `routing/auto.ts` (`gk/auto` scoring), `routes/provider-health.ts`, `auth/session.ts` (signed cookies, CSRF check), `auth/admin-guard.ts`, `routes/auth.ts` (OAuth), `routes/stats.ts` (stats and request log), `routes/playground.ts` and `limits/ip-limiter.ts`.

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
  opt exact miss, eligible
    G->>DB: embed (≤ 1000 ms) + pgvector lookup (≤ 100 ms)
  end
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
Headers such as `x-gatekeeper-provider` are sent with the first byte, which is safe because fallback can't happen after it. Final stream timings can't be added as headers afterwards; they're recorded in the usage row. `server-timing` and `x-gatekeeper-trace` for streams are therefore measured up to the commit (`desc="to-commit"`; the trace has no output stage).

## 5. Degraded modes
| Dependency down | Behaviour |
|---|---|
| Redis | **Hybrid** ([ADR-009](DESIGN_DECISIONS.md#adr-009-hybrid-behaviour-when-redis-is-down), details in [ADR-033](DESIGN_DECISIONS.md)): per-replica in-memory bucket at `rpm / replicas` and `burst / replicas`; budget from last-known spend (Postgres baseline) + local in-flight; warn; reconcile deltas queued (10,000, coalesced) and **drained before the replica goes healthy again**. `/readyz` shows `redis: ok\|degraded\|disabled` but never fails. With no `REDIS_URL` the same local limiter runs permanently. The exact cache is skipped while Redis is absent or degraded. |
| Postgres | Auth LRU keeps serving known keys; usage queue buffers (bounded) then drops oldest with a metric; `/readyz` fails at boot only. The semantic cache is off without a pool; a failed or slow (> 100 ms) lookup is a miss. |
| One provider | Its breaker opens (5 failures in 30 s; probe after 15 s); traffic goes to fallback candidates. |
| All providers | Fast `503 all_providers_unavailable` while breakers are open. |
| Embedding API | 1000 ms timeout → skip the semantic lookup (ADR-041; the store retries the embed in the background, 2 s). No embedding model configured → semantic cache off. |

## 6. Cross-cutting concerns
**Scalability:** scale on concurrent connections (SSE is long-lived), with a per-key concurrent-stream cap. Redis is the shared hot spot (one Lua call + one GET per request). Usage dashboards read rollups before raw partitions.

**Security:** keys stored as SHA-256 + 8-char prefix; admin token never reaches a browser (dashboard uses GitHub OAuth session via same-origin Vercel rewrite); pino redaction of auth headers; tenant id in every cache key and semantic query; fault-injection header honoured only for `debug_trace` keys; body-size, message-count and `max_tokens` caps; no CORS (the dashboard is same-origin through the Vercel rewrite); cookie-authenticated mutations need a JSON content type and the dashboard `Origin` ([ADR-044](DESIGN_DECISIONS.md)); the playground keeps the demo key server-side behind Turnstile, a signed session cookie and a per-session limit ([ADR-046](DESIGN_DECISIONS.md)).

**Performance (p95 15 ms budget):** auth LRU ≈ 0 ms · Lua 1–3 ms · PII scan 0.5–3 ms · exact cache 1–2 ms · JSON 1–3 ms. Keep-alive connection pools per provider (`undici`). Parse the body once. Semantic lookup (embedding call) is measured and reported separately.

## 6a. Deployment (Ship #1, [ADR-028](DESIGN_DECISIONS.md))
One Render free web service (`render.yaml`, region virginia, Docker, final Dockerfile stage `gateway`) talks to Neon Postgres (AWS us-east-1) over its direct connection with verified TLS, and to Groq. Render injects `PORT`; the image sets `HOST=0.0.0.0`. Migrations run at boot. Redis (Upstash) arrives with Ship #2: the Blueprint already declares an optional `REDIS_URL` and `GEMINI_API_KEY` (both `sync: false`) and `GATEWAY_REPLICAS=1`; without them the deployed gateway runs the local limiter and Groq only. The token-based admin API is disabled; keys are minted locally with `pnpm admin` against Neon. For the dashboard (Week 4, built locally, deploy pending) the Blueprint also declares the GitHub login, `SESSION_SECRET`, `DASHBOARD_URL`, `DEMO_API_KEY`, `TURNSTILE_SECRET`, `PLAYGROUND_IP_RPM` and `TRUST_PROXY_HOPS=3` variables; see section 6b.

## 6b. Dashboard, login and playground (Week 4 part 1, [ADR-044](DESIGN_DECISIONS.md) to [ADR-046](DESIGN_DECISIONS.md))
```mermaid
flowchart LR
  B[Browser] -->|/api/* same origin| V[Vercel rewrite]
  V --> GW
  subgraph GW[Gateway]
    AU2["/api/auth/*<br/>GitHub OAuth, gk_session"]
    AD["/api/admin/*, /api/stats/*, /api/usage<br/>token or session"]
    PS["/api/public/stats/*<br/>demo tenant, 30 s cache"]
    PG["/api/playground/*<br/>Turnstile, gk_play, per-session limit"] --> CH["normal /v1 chat + models<br/>demo key from env"]
    HP["/api/health/providers"]
  end
```
- **Browser never holds a secret.** Admin pages use the signed `gk_session` cookie (8 h, GitHub allowlist). The public playground uses a `gk_play` cookie (30 min, a random session id) obtained after a Cloudflare Turnstile check; the demo key (`DEMO_API_KEY`, a `demo`-plan `debug_trace` key) is injected server-side by a scope hook, so the playground exercises exactly the same pipeline, limits and budget as an API client.
- **Admin surface:** `/admin/*` (scripts) and `/api/admin/*` (dashboard) are the same routes. Both accept `ADMIN_TOKEN` or a session; in production only the session path exists because `ADMIN_TOKEN` is unset.
- **Stats** are plain SQL over `usage` (no rollups): overview, timeseries, models, providers and a keyset-paginated request log; public variants are pinned to the demo tenant and cached 30 s.
- **Health page:** `GET /api/health/providers` returns this replica's breaker states and latency EWMA (per replica, so different calls may answer for different replicas) next to `/readyz`.
- **Client IP:** `TRUST_PROXY_HOPS` (default 0 = ignore `X-Forwarded-For`) feeds only the per-IP cap on playground session creation. Behind Vercel → Cloudflare → Render the IP resolves to Vercel egress addresses, which is why the chat limit and the cookie are per session, not per IP (ADR-046).
- **Local dev:** the Vite dev server proxies `/api` and `/readyz` to the gateway (`GATEWAY_URL`, default `http://127.0.0.1:8080`); `ADMIN_DEV_LOGIN` signs in without GitHub (development only).
## 7. Edge cases and failure scenarios
**Streaming:** SSE events and multi-byte UTF-8 split across TCP chunks · upstream error after 200 (no fallback; send error event, log `partial`) · missing usage chunk (estimate + flag) · client abort before/after first byte · slow client (respect `drain`, cap buffer) · upstream stall (idle timeout separate from deadline) · tool-call argument deltas · PII placeholder split across chunks.

**Money:** missing `max_tokens` (plan default is reserved **and** sent upstream) · budget crossed while in flight (allowed; next request blocked) · Redis counter lost (rebuild from `SUM(usage)` with `SET NX`) · unknown model price (fail at boot) · reservation in one month, reconcile in the next (use the reserved month).

**Cache:** stampede on identical misses (no singleflight, see LIMITATIONS) · PII present (exact key from raw prompt, masked response stored, no semantic; a response containing raw PII is never stored) · missing or high temperature, tools, `logprobs`, `n` > 1 and `no-store` bypass · only `finish_reason: stop`, single-choice answers are stored · a cached answer that no longer satisfies the request's `response_format` is a miss · stream hit replayed as one content chunk with a usage chunk only if the client asked for it · stores are background jobs drained at shutdown.

**Providers:** unsupported params stripped per capability table · `400` never retried or failed over · `Retry-After` beyond deadline → next candidate · all breakers open → fast `503` · fallback model has a smaller context window → capability check.

**Ops:** SIGTERM → stop accepting, let streams finish (bounded), flush usage queue · clock skew irrelevant to limits (Redis `TIME`).
