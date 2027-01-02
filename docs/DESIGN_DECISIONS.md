# Design decisions (ADRs)

Each Architecture Decision Record captures one decision: its context, the alternatives that were **rejected** and why, its consequences, and the signal that should make us revisit it. ADRs are never deleted. A changed decision gets a new ADR, and the old one is marked `Superseded by ADR-NNN`.

**Template**
```
## ADR-NNN: Title
- Status: Proposed | Accepted | Superseded by ADR-NNN
- Date: YYYY-MM-DD
### Context        – the problem and forces at play
### Decision       – what we do
### Alternatives   – options considered and why each was rejected
### Consequences   – what gets easier, what gets harder
### Revisit when   – the signal that this stops being appropriate
```

| ADR | Title | Status |
|---|---|---|
| 001 | Modular monolith | Accepted |
| 002 | Node.js + TypeScript | Accepted |
| 003 | Fastify | Accepted |
| 004 | zod with a shallow schema on the chat route | Accepted |
| 005 | Postgres + pgvector as system of record and vector store | Accepted |
| 006 | `pg` + plain SQL migrations, no ORM | Accepted |
| 007 | Redis Lua: token bucket + budget reserve/reconcile in one script | Accepted |
| 008 | Integer micro-dollars and cost snapshots | Accepted |
| 009 | Hybrid behaviour when Redis is down | Accepted |
| 010 | Partition `usage` by month from day one | Accepted |
| 011 | One hosted embedding model in dev and prod | Accepted |
| 012 | Caching defaults and PII rules | Accepted |
| 013 | Resilience: retries, per-replica breaker, fallback before first byte | Accepted |
| 014 | Async batched usage writer | Accepted |
| 015 | In-process auth cache with 30 s TTL | Accepted |
| 016 | GitHub OAuth for the dashboard via same-origin rewrite | Accepted |
| 017 | Hosting: Render + Neon + Upstash + Vercel, Singapore | Accepted |
| 018 | Providers: Groq, Gemini, Ollama; Anthropic fixture-only | Accepted |
| 019 | Enforce a plan default `max_tokens` | Accepted |
| 020 | Run TypeScript with Node's native type stripping | Accepted |
| 021 | mock-provider on raw `node:http` | Accepted |
| 022 | Gateway error contract, request ids and graceful shutdown | Accepted |
| 023 | Streaming proxy: parse every event, forward raw bytes, commit on first visible event | Accepted |
| 024 | Auth, API keys and migrations | Accepted |
| 025 | Usage rows, cost and pricing | Accepted |
| 026 | SDK compatibility is tested black-box | Accepted |
| 027 | Container images and zero-key compose | Accepted |
| 028 | Ship #1 deployment: Render Blueprint + Neon direct connection | Accepted |
| 029 | Provider translation at the adapter boundary; Anthropic mapping | Accepted |
| 030 | Retries, breaker and fallback: parameters and commit point | Accepted |
| 031 | Routing: plans, aliases and tiers | Accepted |
| 032 | Embeddings: no cross-model fallback; Gemini at 768 dimensions | Accepted |
| 033 | Rate limiter and budgets: Lua, fixed point, rebuild, degraded mode | Accepted |
| 034 | Exact cache: canonical raw request, tenant-scoped Redis key | Accepted |
| 035 | Semantic cache: pgvector HNSW, filtered, no prompt text stored | Accepted |
| 036 | PII masking: reversible placeholders, streaming restorer, cache interplay | Accepted |
| 037 | Injection scoring: weighted heuristics, LLM classifier deferred | Accepted |
| 038 | `response_format` validation with an interpreting JSON Schema validator | Accepted |
| 039 | Cache failure policy: every cache error is a miss | Accepted |
| 040 | A cache hit costs $0 but still consumes a rate-limit token | Accepted |
| 041 | Semantic cache threshold 0.92 and embed timeout 1000 ms, from measurement (threshold amended by ADR-047: now 0.98) | Accepted |
| 042 | `gk/auto`: heuristic complexity router, no LLM classifier | Accepted |
| 043 | Debug trace header and fault injection, `debug_trace` keys only | Accepted |
| 044 | Dashboard auth: hand-rolled GitHub OAuth + HMAC session cookie; admin API on in prod via session only | Accepted |
| 045 | Stats API: SQL aggregates over `usage`, one failure predicate, per-row `saved_micros` | Accepted |
| 046 | Playground protection: server-side demo key, Turnstile, session cookie with a per-session window (amended 2026-12-31 from IP-bound), demo plan $5/month | Accepted |
| 047 | Native Gemini embeddings with `SEMANTIC_SIMILARITY`, threshold 0.98, reason in the cache trace (amends ADR-041; threshold amended by ADR-048: now 0.95 plus a judge) | Accepted |
| 048 | Two-stage semantic cache: embeddings for recall, an LLM judge for precision; stores `prompt_text` | Accepted |

---

## ADR-001: Modular monolith
- Status: Accepted · Date: 2026-11-29
### Context
One developer, 4 weeks, and a hard latency budget (p95 overhead < 15 ms). Every pipeline stage runs on every request.
### Decision
One deployable gateway process, scaled horizontally, composed of independent workspace packages (`sse-proxy`, `ratelimit`, `providers`, `semcache`, `pii-scrub`) with no imports from `apps/`.
### Alternatives
- **Microservices** (auth, limits, cache as services): each hop adds network latency and failure modes; operational cost far beyond the timeline. Rejected.
- **Single package, no module boundaries:** fastest start, but the packages couldn't be tested, published or reasoned about in isolation. Rejected.
### Consequences
In-process calls, one deploy, one log stream. Packages must keep clean interfaces; that discipline is self-enforced.
### Revisit when
Different parts need independent scaling or release cadence (e.g. a heavy ML guardrail needing GPUs).

## ADR-002: Node.js + TypeScript
- Status: Accepted · Date: 2026-11-29
### Context
I/O-bound proxy workload; developer fluency in JS; the official `openai` npm SDK is the compatibility oracle.
### Decision
Node.js (current LTS), TypeScript strict, ESM, pnpm workspaces.
### Alternatives
- **Go:** lower, steadier latency and memory; most production gateways at scale use it. Rejected for learning-curve cost within 4 weeks.
- **Rust:** best tail latency; steepest curve. Rejected.
- **Python (FastAPI):** richest AI ecosystem; higher per-request overhead and GIL-bound CPU work. Rejected.
### Consequences
CPU-heavy work (regex over large prompts, JSON) shares the event loop and can raise p99.
### Revisit when
Event-loop lag shows up in p99 under load. First step: move scanning to worker threads; only then consider another language.

## ADR-003: Fastify
- Status: Accepted · Date: 2026-11-29
### Context
Need low overhead, structured logging, request ids and raw stream control for SSE.
### Decision
Fastify with built-in pino; SSE routes take over the raw response (`reply.hijack()`).
### Alternatives
- **Express:** ubiquitous; slower, weaker typing, no built-in logging/validation conventions.
- **Hono:** tiny and Web-standard, ideal for edge runtimes; smaller Node plugin ecosystem and a different (Web Streams) backpressure model.
- **Raw `node:http`:** least overhead, most boilerplate.
### Consequences
Streaming routes bypass much of Fastify, so its benefits are mostly on admin and non-stream routes.
### Revisit when
Deploying to an edge runtime (→ Hono).

## ADR-004: zod with a shallow schema on the chat route
- Status: Accepted · Date: 2026-11-29
### Context
Every boundary must be validated, but a full parse of large `messages` arrays costs CPU on the hot path, and OpenAI adds fields often.
### Decision
zod everywhere. On `/v1/chat/completions`, validate only the fields the gateway reads and `.passthrough()` the rest. Benchmark parse cost during the k6 phase.
### Alternatives
- **TypeBox + Fastify's Ajv:** compiled validators and fast serialisers; two schema styles in one codebase.
- **Full strict zod schema:** strongest guarantees; slowest, and breaks when OpenAI adds fields.
### Consequences
Unknown fields reach the provider adapter, which must strip unsupported params itself.
### Revisit when
Profiling puts validation in the top 3 hot-path costs.

## ADR-005: Postgres + pgvector as system of record and vector store
- Status: Accepted · Date: 2026-11-29
### Context
Need relational data, SQL analytics and vector similarity, with no extra infrastructure.
### Decision
One Postgres (pgvector) for tenants, keys, prices, usage and the semantic cache. Local `pgvector/pgvector` image; Neon in prod.
### Alternatives
- **Dedicated vector DB (Qdrant, Pinecone):** better ANN filtering at scale; one more service to run and secure.
- **Redis vector search:** one fewer round trip; RAM-bound and a different product on Upstash.
- **ClickHouse/Timescale for usage:** much faster analytics; another system.
### Consequences
HNSW post-filtering can miss rows under strict tenant filters (see DATABASE_DESIGN).
### Revisit when
Usage reaches tens of millions of rows with heavy dashboards (→ rollups, then ClickHouse) or the semantic cache reaches millions of vectors.

## ADR-006: `pg` + plain SQL migrations, no ORM
- Status: Accepted · Date: 2026-11-29
### Context
Need vector operators, partitioning, BRIN and full control of SQL; learning goal.
### Decision
`pg` driver, numbered `.sql` migrations, a small migration runner, zod parsing of rows in repository functions.
### Alternatives
- **Kysely** (typed query builder, not an ORM): type safety without hiding SQL; one more dependency. Candidate if hand-typed rows drift.
- **Prisma/Drizzle:** fast start; clumsy pgvector/partitioning support; ORMs excluded by project rules.
### Consequences
Row types are maintained by hand; integration tests catch drift.
### Revisit when
Query count grows enough that typing errors recur.

## ADR-007: Redis Lua — token bucket + budget reserve/reconcile in one script
- Status: Accepted (implementation details refined by [ADR-033](#adr-033-rate-limiter-and-budgets-lua-fixed-point-rebuild-degraded-mode): integer fixed-point bucket, reconcile is its own script) · Date: 2026-11-29
### Context
Limits must hold across 3 replicas; budgets must not be overspent by concurrent requests.
### Decision
One Lua script per request does bucket refill/check/decrement and reserves the maximum possible cost against the tenant's monthly budget, using Redis `TIME`. A second call reconciles with the actual cost. Keys share a `{t:<tenant>}` hash tag.
### Alternatives
- **Sliding-window log/counter:** more accurate rolling windows; log variant costs memory per request.
- **GCRA:** one timestamp per key; equivalent semantics, harder to explain.
- **In-memory per replica:** limits multiply by replica count.
- **Postgres ledger:** exact and durable; 5–20 ms and lock contention per request.
- **Post-hoc budget check:** unbounded overspend under concurrency.
### Consequences
One Redis round trip on the hot path; reservations are pessimistic.
### Revisit when
Redis RTT dominates overhead, or real invoicing needs a durable ledger.

## ADR-008: Integer micro-dollars and cost snapshots
- Status: Accepted · Date: 2026-11-29
### Context
Floating point drifts; prices change over time.
### Decision
Money is `bigint` micro-dollars. `model_prices` has `effective_from`. Each usage row stores `cost_micros` computed at request time and never recomputed.
### Alternatives
- **`numeric`/decimal:** exact but slower and awkward in JS (needs a decimal library).
- **Recompute cost from tokens on read:** history changes when prices change.
### Consequences
Sub-micro-dollar rounding (documented rounding rule).
### Revisit when
Never for this project.

## ADR-009: Hybrid behaviour when Redis is down
- Status: Accepted (details superseded by [ADR-033](#adr-033-rate-limiter-and-budgets-lua-fixed-point-rebuild-degraded-mode): local limits also divide `burst`, recovery drains the replay queue before going healthy, `/readyz` reports `redis`) · Date: 2026-11-29
### Context
Fail-closed protects money but makes Redis a single point of failure; fail-open keeps apps running but removes all limits.
### Decision
Each replica falls back to an in-memory bucket at `rpm / expected_replicas` and a budget check against last-known spend plus local in-flight; caches are skipped; a warning and `redis_degraded` metric are emitted; reconcile deltas are queued and replayed.
### Alternatives
- **Fail-closed (503):** safest for money; gateway availability = Redis availability.
- **Fail-open:** most available; a Redis outage plus a runaway client is unbounded spend.
### Consequences
Limits become approximate during the outage; more code paths to test.
### Revisit when
Strict compliance requires exact limits at all times (→ fail-closed).

## ADR-010: Partition `usage` by month from day one
- Status: Accepted · Date: 2026-11-29
### Context
`usage` is append-only and grows fastest. Retention by dropping a month should be cheap. MVP volume alone wouldn't justify it; this decision is also a learning goal.
### Decision
`PARTITION BY RANGE (ts)`. PK `(id, ts)`, `UNIQUE (request_id, ts)` with `ts` fixed at request start so insert retries stay idempotent. The migration creates the current month + 3 ahead + `DEFAULT`; an advisory-lock-guarded `ensure_partitions()` runs at boot and daily.

> **Note (2026-11-30, Step 6 review):** `request_id` may be caller-supplied (a validated `x-request-id`), so `UNIQUE (request_id, ts)` could silently drop one of two distinct requests that reuse an id in the same millisecond. Migration `0003_usage_row_uid.sql` adds a gateway-generated `row_uid` and replaces the constraint with `UNIQUE (row_uid, ts)`; `request_id` stays as a non-unique, indexed correlation id. The partitioning decision itself is unchanged.
### Alternatives
- **Plain table + BRIN on `ts`:** simplest; allows `UNIQUE(request_id)`; retention needs bulk `DELETE`.
- **pg_partman:** automated partition management; extension availability on Neon must be checked; extra moving part.
### Consequences
Unique constraints must include `ts`. Missing future partitions fall into `DEFAULT` (and must be detected).
### Revisit when
Moving analytics to a columnar store.

## ADR-011: One hosted embedding model in dev and prod
- Status: Accepted · Date: 2026-11-29
### Context
Different embedding models produce different vector spaces; hit and wrong-hit rates measured in dev wouldn't transfer to prod. Render can't run Ollama.
### Decision
Gemini `gemini-embedding-001` with `output_dimensionality = 768` in both environments (verify model name and parameter against docs at implementation). `embedding_model` stored per row. Tests use a deterministic fake embedder. 80 ms timeout → skip semantic lookup (amended by ADR-041: now 1000 ms).
### Alternatives
- **Ollama `nomic-embed-text` in dev, a different model in prod:** $0 dev; measurements don't transfer.
- **Local ONNX model in-process (MiniLM, 384-d):** no network; CPU on the event loop and RAM pressure on free tiers.
### Consequences
Dev semantic-cache work needs a free Gemini key; external dependency on the hot path (bounded by timeout).
### Revisit when
Free-tier limits or latency become a problem → local ONNX in a worker thread.

## ADR-012: Caching defaults and PII rules
- Status: Accepted (refined by [ADR-034](#adr-034-exact-cache-canonical-raw-request-tenant-scoped-redis-key), ADR-035 and ADR-036) · Date: 2026-11-29
### Context
Caching saves money but risks wrong or leaked answers.
### Decision
Exact and semantic caches **on by default**, switchable per tenant (`cache_exact`, `cache_semantic`). Eligibility: temperature ≤ 0.2, no tools, no `no-store` header; semantic only for single-turn requests, threshold 0.95 (amended by ADR-041: now 0.92). When PII is detected: the exact key is built from the **raw** normalised request, the **masked** response is stored, and the semantic cache is skipped.
### Alternatives
- **Semantic opt-in:** safer for personalised apps; fewer demo hits.
- **Masked-prompt keys:** more hits; two prompts differing only in PII value would share an answer.
- **No caching when PII present:** simplest; loses savings.
### Consequences
The README must report the wrong-hit rate because semantic caching is on by default.
### Revisit when
A tenant reports a wrong semantic hit → raise threshold or make semantic opt-in.

## ADR-013: Resilience — retries, per-replica breaker, fallback before first byte
- Status: Accepted (parameters made concrete, and fallback widened to 401/403/404, by [ADR-030](#adr-030-retries-breaker-and-fallback-parameters-and-commit-point)) · Date: 2026-11-29
### Context
Providers time out, rate-limit and fail. Once bytes reach the client, a different model can't continue the same answer.
### Decision
Max 2 retries with exponential backoff + full jitter, honouring `Retry-After`, inside one overall deadline; never retry 400/401/403. Hand-written circuit breaker per provider, in memory per replica (closed → open after N failures in a window → half-open single probe). Fallback chain only before the first byte.
### Alternatives
- **`opossum` library:** battle-tested; less learning.
- **Breaker state shared in Redis:** replicas open together; extra Redis call and coupling.
### Consequences
With 3 replicas each learns independently (up to 3 × N failures before all open).
### Revisit when
Many replicas (20+) → shared state or mesh-level outlier detection.

## ADR-014: Async batched usage writer
- Status: Accepted · Date: 2026-11-29
### Context
A synchronous insert adds 2–20 ms to every request.
### Decision
Bounded in-process queue flushed every ~1 s or 100 rows with a multi-row `INSERT … ON CONFLICT DO NOTHING`. Flushed on graceful shutdown; drops oldest with a metric if Postgres is down too long.
### Alternatives
- **Synchronous insert:** durable, slower.
- **Redis Stream + consumer:** survives crashes; one more moving part.
### Consequences
A hard crash loses ≤ ~1 s of rows; Redis spend counters are already updated, so budgets stay safe.
### Revisit when
Usage rows drive customer billing (→ Redis Stream or outbox).

## ADR-015: In-process auth cache with 30 s TTL
- Status: Accepted (the Week 2 pub/sub invalidation was not built; the 30 s lag also applies to budget changes) · Date: 2026-11-29
### Context
A Postgres lookup per request (especially to Neon over the network) would consume most of the overhead budget.
### Decision
LRU keyed by key hash, 30 s TTL, negative results cached briefly.
### Alternatives
- **Postgres every request:** instant revocation; +1–10 ms.
- **Redis cache:** shared; one extra RTT unless merged into the limit script.
### Consequences
Revocation can take up to 30 s to apply.
### Revisit when
Instant revocation is required → Redis pub/sub eviction.

## ADR-016: GitHub OAuth for the dashboard via same-origin rewrite
- Status: Accepted (implemented by [ADR-044](#adr-044-dashboard-auth-hand-rolled-github-oauth--hmac-session-cookie-admin-api-on-in-prod-via-session-only)) · Date: 2026-11-29
### Context
The admin token must never reach a browser. Dashboard (Vercel) and gateway (Render) are different sites; browsers block third-party cookies.
### Decision
GitHub OAuth on the gateway; allowlist `ADMIN_GITHUB_LOGINS`; signed httpOnly `Secure` `SameSite=Lax` session cookie. Vercel rewrites `/api/*` to the gateway so the cookie is first-party. Admin API accepts the admin token **or** a session. Built in Week 4; the CLI with the admin token suffices until then.
### Alternatives
- **Token pasted into the dashboard at runtime:** simplest; token handled in browser memory.
- **Own username/password login:** password storage and reset flows to build.
### Consequences
OAuth app setup, callback URLs per environment, CSRF care (`SameSite=Lax` + JSON-only mutations).
### Revisit when
Multiple organisations need their own admins (→ proper RBAC).

## ADR-017: Hosting — Render + Neon + Upstash + Vercel, Singapore
- Status: Accepted (region superseded by [ADR-028](#adr-028-ship-1-deployment-render-blueprint-virginia--neon-direct-connection-admin-api-off-in-prod): us-east-1 / virginia) · Date: 2026-11-29
### Context
Goal: fast, easy, free. Redis RTT across regions alone would break the 15 ms overhead target.
### Decision
All backing services in the same region (Singapore / AWS ap-southeast-1); one prod gateway replica. The 3-replica proof and the headline overhead benchmark run locally in docker compose and are labelled as such. k6 never targets prod Upstash (command quota).
### Alternatives
- **Fly.io:** easy multi-machine; free tier limited.
- **Single VPS with docker compose:** real 3 replicas, lowest latency; you operate the server.
### Consequences
Render free instances sleep when idle (cold starts are reported honestly).
### Revisit when
Real users depend on uptime → paid instance or VPS.

## ADR-018: Providers — Groq, Gemini, Ollama; Anthropic fixture-only
- Status: Accepted · Date: 2026-11-29
### Context
Only free providers are available; no test may call a paid API.
### Decision
OpenAI-compatible adapter for Groq, Gemini, Ollama and mock-provider. Anthropic adapter is built against recorded/hand-written fixtures only and is first in the cut line after OTel.
### Alternatives
- **Buy an Anthropic key with a hard cap:** live demo of translation; small cost.
- **Skip Anthropic entirely:** loses the core learning goal of protocol translation.
### Consequences
The live demo routes only across Groq and Gemini (Ollama locally).
### Revisit when
A paid key becomes available.

## ADR-019: Enforce a plan default `max_tokens`
- Status: Accepted · Date: 2026-11-29
### Context
Without `max_tokens`, the maximum possible cost is the model's full output limit, which makes budget reservations huge.
### Decision
Each plan has `default_max_tokens` and `max_max_tokens`. If a request omits `max_tokens`, the gateway reserves for and sends the default upstream.
### Alternatives
- **Reserve the plan cap but don't send it:** actual spend can exceed the reservation.
- **Reserve the model maximum:** safe but blocks tenants near their limit.
### Consequences
A documented behaviour difference from calling OpenAI directly (long answers may be truncated unless `max_tokens` is set).
### Revisit when
Tenants complain about truncation → raise plan defaults.

## ADR-020: Run TypeScript with Node's native type stripping
- Status: Accepted · Date: 2026-11-29
### Context
Node 26 can execute `.ts` files directly by erasing type annotations. A build step adds output to keep in sync and slows the edit-run loop.
### Decision
No build step. Node runs `.ts` source directly in dev and in the Docker image; `tsc --noEmit` only type-checks. `tsconfig.base.json` enforces `erasableSyntaxOnly`, `verbatimModuleSyntax` and `allowImportingTsExtensions`.
### Alternatives
- **`tsc` build to `dist/` + `tsx` for watch mode:** the conventional setup, and npm publishing works out of the box; adds a build step, generated output and a dependency.
- **Bundler (esbuild/tsup):** fast single-file output; more tooling and harder-to-read stack traces.
### Consequences
No `enum`, `namespace` or constructor parameter properties; relative imports end in `.ts`. TypeScript is pinned to 6.0.3 because typescript-eslint 8.74 supports < 6.1. The packages we publish to npm (`ratelimit`, `pii-scrub`) will need their own `tsc` emit step at publish time.
### Revisit when
Startup time or runtime behaviour of type stripping causes problems, or a dependency requires non-erasable syntax.

## ADR-021: mock-provider on raw `node:http`
- Status: Accepted · Date: 2026-11-29
### Context
The mock exists to misbehave on purpose: added latency, slow streams, hangs, connections cut mid-stream, accurate abort counting. Those depend on precise control of the socket and response lifecycle.
### Decision
Build the mock on raw `node:http` with zod for body validation. It doesn't depend on the gateway, and the gateway never imports it.
### Alternatives
- **Fastify (same as the gateway):** one framework across the repo, with routing and validation built in. But its reply lifecycle and hooks sit between our code and the socket, which makes deliberate faults (destroying mid-stream, hanging) less direct.
- **An off-the-shelf mock (WireMock, Prism, a recorded-fixture server):** nothing to write, but poor support for paced SSE, abort accounting and per-request fault headers.
### Consequences
We write our own routing, body cap and error helper (about 300 lines). The edge cases had to be handled explicitly; the review found 8, all fixed.
### Revisit when
The mock needs many more routes (embeddings, tools, admin) and the hand-written routing becomes the main cost.

## ADR-022: Gateway error contract, request ids and graceful shutdown
- Status: Accepted · Date: 2026-11-29
### Context
Clients use the official OpenAI SDKs, so every error must parse as an OpenAI error. Errors must never leak internals. Requests must be traceable across the client's logs and ours. Render sends SIGTERM on every deploy, while streams may be in flight.
### Decision
- **One error path:** `replyWithError` handles route errors, 404s, Fastify framework errors (`frameworkErrors`) and draining rejections. Valid 4xx/5xx statuses are preserved. 5xx messages are replaced by a generic message with the request id unless the error is explicitly `expose`d. Only allowlisted protocol headers (`Retry-After`, `WWW-Authenticate`, `x-ratelimit-*`) are forwarded. Fastify's `FST_ERR_*` codes are mapped to stable public codes.
- **Probes are exempt:** `/healthz` and `/readyz` return `{status:…}` bodies, because they serve the platform, not API clients.
- **Request id:** a caller's `x-request-id` is kept only if it matches `[A-Za-z0-9._-]{1,128}`; otherwise we generate a UUID. It is echoed on every response and logged as `request_id`. It is not trusted to be unique.
- **Shutdown:** the first signal sets draining (`/readyz` 503, new API requests get an OpenAI 503 with `connection: close`), then calls `app.close()` to wait for in-flight requests. A referenced deadline timer forces exit 1, and a second signal also exits 1.
### Alternatives
- **Always generate request ids:** ids can't be spoofed, but callers lose cross-system tracing.
- **Fastify's default error bodies and `return503OnClosing`:** less code, but the error bodies aren't OpenAI-shaped and they skip our request-id header.
- **Readiness probes using the OpenAI error shape:** consistent with the API, but platforms and humans read `{status}` more easily, and probes aren't part of the API.
### Consequences
Every new error source must go through `replyWithError` or throw an `ApiError`. Usage rows will need a gateway-generated key (as planned: `request_id` + `ts`), not the caller's id alone.
### Revisit when
We put a load balancer that injects its own trace ids in front of the gateway, or adopt W3C `traceparent` with OpenTelemetry (Week 4), which may replace or complement `x-request-id`.

## ADR-023: Streaming proxy: parse every event, forward raw bytes, commit on first visible event
- Status: Accepted · Date: 2026-11-29
### Context
The gateway must stream with minimal overhead. It also has to read usage, measure TTFT, filter the injected usage chunk, normalise errors and, later, restore PII placeholders. Fallback to another provider is only possible before the client has received anything.
### Decision
- `packages/sse-proxy` parses the upstream stream incrementally (WHATWG rules, a bounded event size, linear scanning). Every data event is JSON-parsed and classified as content, usage-only, error or `[DONE]`. The event's **original bytes** are forwarded, not re-serialised.
- The reply is committed (`reply.hijack()`, `writeHead(200)`) only when the first **client-visible** event is ready. Any failure before then is a normal JSON error with a mapped status.
- After commit, failures become a gateway-generated `upstream_stream_error` SSE event with no `[DONE]`. Upstream error events are replaced, never forwarded. Comment and heartbeat blocks are forwarded once committed.
- `include_usage` is always requested upstream. The usage-only chunk is dropped unless the client asked for it.
- Timing separates upstream wait, downstream drain wait and gateway overhead.
- Built-in `fetch` with `AbortSignal.any` (client abort plus headers, idle and total timeouts).
### Alternatives
- **Raw byte pipe (`pipeline(upstream, res)`):** the lowest overhead and simplest code. But there is no usage, no TTFT, no PII restore, no error normalisation and no safe point for fallback.
- **Parse and re-serialise every chunk:** lets us rewrite fields (such as `model`). It costs extra CPU per chunk and risks changing the provider's output subtly.
- **`undici.request` instead of `fetch`:** lower per-request overhead, but one more dependency and a non-standard API. Revisit if k6 shows `fetch` dominating overhead.
### Consequences
JSON parsing per chunk costs microseconds. Live: overhead was 0.5–3 ms per request against the mock once warm. The response `model` field carries the provider's name. Weeks 2 and 3 (fallback, PII restore) plug into the pre-commit and per-event hooks.
### Revisit when
k6 shows per-chunk parsing or `fetch` is a measurable share of overhead, or we need to rewrite chunk contents anyway (aliases, PII), at which point re-serialising may become the simpler option.

## ADR-024: Auth, API keys and migrations
- Status: Accepted · Date: 2026-11-29
### Context
Step 5 puts Postgres behind the gateway: tenant API keys authenticate every `/v1/*` call, operators manage tenants and keys, and the schema must evolve safely with several replicas booting at once.
### Decision
- **Key hashing:** keys are `gk_` + 32 random bytes (256 bits of entropy). Only the SHA-256 hash and an 8-character prefix are stored; the full key is shown once.
- **One 401 for every failure:** same status, code (`invalid_api_key`) and `www-authenticate: Bearer` challenge everywhere; the message differs only for a missing header (it tells the caller how to send a key and says nothing about any key). Malformed, unknown, revoked and tenant-disabled keys all return the identical `Invalid API key provided.` body, so the response never reveals which case it was. Malformed keys are rejected without a DB lookup.
- **Auth is a hook of the encapsulated `/v1` plugin scope**, not a URL-prefix test, so router normalisation (percent-encoded paths, absolute-form targets, trailing slashes) can't route around it. Revocation evicts by key hash and drops the in-flight lookup, so a request after a revoke never reuses a pre-revoke result.
- **Auth always on:** there is no bypass flag. `DATABASE_URL` is required; the gateway refuses to start without Postgres. Local dev uses `pnpm db:seed`.
- **Lookup cache:** a positive LRU (30 s TTL) and a separate, smaller negative cache (5 s TTL, 1000 entries), keyed by hash. Concurrent misses are coalesced into one query. A DB failure on a miss gives 503; cached keys keep working.
- **CLI talks to Postgres directly** through the same repository functions as the admin routes, so it works without a running gateway.
- **Migrations:** plain SQL files in `db/migrations/`, each applied in its own transaction with its `schema_migrations` row, under a session advisory lock. They run at boot (`MIGRATE_ON_BOOT`, default true) and by command (`pnpm db:migrate`). Checksums are computed after normalising CRLF to LF. Expand/contract rule: no renames or drops in the same deploy as the code that stops using them.
### Alternatives
- **bcrypt/argon2:** built for low-entropy passwords; adds ~100 ms per request or forces a cache for nothing. Rejected.
- **HMAC with a server-side pepper:** protects hashes if only the DB leaks, but adds a secret to rotate and keep identical on every replica. Rejected for now.
- **`AUTH_DISABLED` flag in dev:** a flag that can leak into production. Rejected; seeding a key is one command.
- **CLI calling the HTTP API:** needs a running gateway and an admin token. Rejected.
- **Migrate by command only:** safer for big migrations, but every deploy needs an extra step and a forgotten one boots a broken app. Kept as an option via `MIGRATE_ON_BOOT=false` (the gateway then exits if migrations are pending).
- **Raw-byte checksums:** a Windows checkout with CRLF would change every checksum. Rejected.
- **One shared cache:** junk keys could evict valid ones. Rejected in favour of the separate negative cache.
### Consequences
Auth costs one SHA-256 and a Map lookup on a hit. Revocation is immediate on the replica that handled it and takes up to 30 s elsewhere (negative entries live 5 s). Migrations cannot use `CREATE INDEX CONCURRENTLY`.
### Revisit when
- Hashes could leak without the DB (reconsider an HMAC pepper), or keys become human-chosen (switch to a slow hash).
- 30 s revocation lag is unacceptable (add Redis pub/sub invalidation, Week 2).
- We need non-transactional migrations or the boot-time migration delays startup noticeably.
- Junk-key traffic is high enough to need per-IP throttling before auth.

---

## ADR-025: Usage rows, cost and pricing
- Status: Accepted · Date: 2026-11-30
### Context
Step 6 turns the "chat completed" log line into a `usage` row per request, with a cost. The dashboard, budgets (Week 2) and the "$ saved" metric all read that table, so what a row means and how its cost is computed must be exact and conservative. Prices live in `model_prices` (ADR-008).
### Decision
- **List price is recorded even on free tiers.** Groq's free tier bills $0, but the row carries the price we would pay at list price. A budget or a "$ saved" chart built on $0 rows would be meaningless. Ollama's list price is 0 because it runs locally.
- **Prices are seeded by migration `0002_seed_model_prices.sql` and changed with `pnpm admin price:set`.** Rows are dated (`effective_from`) and never updated, so history stays and a future price can be scheduled. The seed has the source and date in a comment. `model` is the upstream model name, `provider` the provider id.
- **The price book is in memory**, loaded at boot and refreshed every 5 minutes (a failed refresh logs and keeps the last good copy). Lookup returns the latest row with `effective_from <= ts`, where `ts` is the request start.
- **The gateway refuses to boot if any catalogue model has no price effective now.** It logs the missing `provider/model` pairs and the `price:set` hint, then exits 1.
- **Cost** is computed in BigInt: `ceil((uncached x input + cached x cached_input + output x output) / 1,000,000)`, uncached = `max(input - cached, 0)`. Rounding up is deliberate: it never under-reports and overstates by under $0.000001 per request.
- **Cached input** uses the provider's `prompt_tokens_details.cached_tokens`. Groq publishes no cached price, so the seed uses its full input price.
- **One row per authenticated chat request**, whatever the outcome (success, 400, 404, upstream error, timeout, client abort, mid-stream failure). Requests rejected before auth (401) stay log-only, because `usage.tenant_id` is required.
- **Estimation: `ceil(chars / 4)`** when the provider reported no usage but output may exist (client abort mid-stream, mid-stream error or idle timeout, a stream that ended without a usage chunk). Input counts message text and tool-call arguments; output counts streamed `content`, `reasoning`, `reasoning_content` and tool-call arguments. The row has `usage_estimated = true`. Failures before any output keep tokens null and cost 0.
- **`ts` is fixed once**, in a chat-scoped hook that runs after auth and before the body is read, together with a server-generated `row_uid` (migration 0003). `(row_uid, ts)` is the idempotency key, so a retried batch insert (`ON CONFLICT DO NOTHING`) cannot double-count, while two requests that reuse a caller-supplied `x-request-id` still each get a row. `request_id` is the correlation id (logs, response header), non-unique and indexed.
- **A once-only recorder per request** is shared by the handler, the route error handler (body-parser errors: `invalid_json`, `request_too_large`, `unsupported_media_type`) and a 5 s fallback for clients that vanish before the handler runs. A stream records its outcome before awaiting upstream cleanup, and shutdown waits for in-flight requests to record (bounded by half the shutdown deadline) before the usage writer closes.
- **Estimation requires observed output.** The HTTP commit decides the status; estimates are only made when a content, reasoning or tool-call delta was seen. A role-only chunk followed by a failure records tokens null and cost 0.
- **Cost is a bigint end to end** (compute, row, SQL parameter as a decimal string, log line). A value above Postgres `bigint` is clamped to 2^63-1 with a warning; a non-zero cost is never recorded as 0.
- **Price timestamps are millisecond-exact:** the CLI rejects more than 3 fractional digits and a CHECK constraint on `model_prices.effective_from` enforces it, because the price book holds JS `Date`s.
- **Writing** goes through the batched writer of ADR-014: bounded queue (10,000 rows, drop oldest), 100-row multi-row inserts, 1 s timer, exponential backoff on failure, final flush at shutdown after in-flight requests have drained.
### Alternatives
- **Record $0 on free tiers:** rejected; it makes the dashboard and budgets meaningless.
- **Warn and record $0 when a price is missing:** rejected; the error would be silent and the budget wrong. Failing at boot is loud and cheap to fix.
- **CLI-only price management (no seed migration):** rejected; a fresh clone (and CI) would not boot. The migration gives a working default and the CLI handles change.
- **A tokenizer dependency (e.g. `gpt-tokenizer`) for estimates:** exact only for OpenAI-family models, wrong for Llama/gpt-oss on Groq, and CPU on the request path. It still could not make a partial stream exact. Rejected for chars/4, labelled as an estimate.
- **Round half-up or truncate cost:** truncation lets many tiny requests cost $0 in total. Rejected for ceil.
- **Float arithmetic for cost:** rejected (ADR-008).
- **Await the insert in the request path:** adds a DB round trip to every request's latency. Rejected (ADR-014).
### Consequences
Every authenticated request is accounted for, with a cost that never understates. Estimates are about +-20% and flagged. A crash loses up to about 1 s of rows. Prices must be kept current by hand. Adding a model to the catalogue requires a price first.
### Revisit when
- A provider publishes a cached-input price or changes list prices (add dated rows), or bills differently from list price (add a real-cost column).
- Estimate error matters (aborts are a large share of spend) or a provider's tokenizer is available cheaply: replace chars/4 for that provider.
- Free-tier use ends and recorded cost should follow actual invoices: reconcile against provider billing exports.
- 401 volume or abuse analysis needs pre-auth data: add a separate, tenant-less table rather than relaxing `usage.tenant_id`.
- Several replicas make the 5-minute price refresh too slow: add Postgres `LISTEN/NOTIFY`.
- Row loss on crash is unacceptable (for example, used for invoicing): write synchronously or via a durable queue.

## ADR-026: SDK compatibility is tested black-box
- **The official `openai` SDK (pinned, 7.65.0) is the oracle.** `tests/compat` starts the real `mock-provider` and `gateway` entry points (`main.ts`) as child processes on free ports, creates a throwaway tenant and key, and talks to the gateway with `new OpenAI({ baseURL, apiKey })` and nothing else changed. It covers models, non-stream, stream with `include_usage`, the `stream()` helper, abort, error classes, request-id echo and the resulting usage rows.
- **Separate workspace, not in `pnpm test`.** It needs Postgres and spawns processes, so it runs as `pnpm test:compat` (own Vitest config, own CI step after the unit tests). Children get an explicit minimal env: no `--env-file`, and `GROQ_API_KEY` is never inherited by the mock-only suite.
- **Live Groq smoke test is opt-in** (`pnpm test:compat:live`, `GK_LIVE=1`): two tiny requests on the free tier, shape and usage asserted, never content. It skips cleanly otherwise.
- **SDK retries stack with gateway retries.** The SDK retries 408/409/429/5xx twice by default (`maxRetries: 2`). From Week 2 the gateway retries upstream too, so one client call can mean up to 3 x 3 upstream attempts. The tests pin `maxRetries: 0` to see real status codes; document that clients may want to lower it.
- **SDK behaviour worth knowing:** aborting a raw `for await` stream ends iteration without throwing; only the `stream()` helper (and an abort before headers) throws `APIUserAbortError`.
### Alternatives
- **In-process (`buildApp` + `listen(0)`):** faster and debuggable, and it is what the gateway's integration tests already do. Rejected for compatibility: it skips config parsing, env handling, migrations at boot and real sockets/process lifecycle, which is what apps will actually hit.
- **Inside the gateway package:** would add `openai` as a dependency of the deployable app and let tests import internals. Rejected to keep the SDK dependency out of the runtime and the test honest.
### Consequences
Slower (about 8 s: two process boots plus 1 s usage flush polling), needs Docker Postgres, and failures need child output to diagnose (printed when startup fails). On Windows `child.kill()` is a hard kill, so shutdown paths are not exercised here.
### Revisit when
- The suite grows enough that boot cost matters: share one stack through a Vitest `globalSetup`.
- Several replicas or Redis are needed: move to `tests/replicas`, or drive it from docker compose.
- Another SDK (Python, Anthropic) must be supported: add a sibling package per SDK.

## ADR-027: Container images and zero-key compose
- **One root `Dockerfile` with two targets** (`gateway`, `mock-provider`), `node:26-slim`, non-root `node` user, exec-form `CMD` so SIGTERM reaches node (verified: graceful shutdown, exit 0 in under a second). Compose builds the targets; `seed` reuses the `gateway` target.
- **No compile step.** Node 26 strips types, `erasableSyntaxOnly` is already on, and `main.ts` is what `pnpm start` and the compat suite run. Production deps come from `pnpm install --frozen-lockfile --prod --filter <app>...`, not `pnpm deploy`: Node refuses to strip types under `node_modules`, and `deploy` copies workspace packages (`@gatekeeper/providers`, `sse-proxy`) there. The pnpm workspace symlinks keep their real path outside `node_modules`. The repo layout is kept in the image because `migrate.ts` resolves `db/migrations` relative to its own file (`/app/db/migrations`).
- **Seed as a compose service.** `seed` runs after the gateway is healthy and prints a random key, read with `docker compose logs seed`. Each `up` mints another `local-dev` key (old ones keep working). It runs with `NODE_ENV=development` because the CLI refuses production; the gateway itself runs as production.
- **No secrets in images or defaults.** `.dockerignore` excludes `.env*` (not `.env.example`). `GROQ_API_KEY` and `ADMIN_TOKEN` pass through as `${VAR:-}`; empty means unset (the config already treats `''` as unset; T-061). Compose interpolates the repo's `.env`, so a user's own key there is an explicit opt-in. Host ports are `127.0.0.1`-bound and overridable.
- **Node is pinned to an exact tag** (`node:26.13.1-slim`, one `ARG NODE_IMAGE` at the top of the `Dockerfile`), matching the local Node. Digest pinning is deferred until automated dependency updates (Renovate or Dependabot) exist; without them a digest would silently stop receiving security patches.
- **Image contents:** `.dockerignore` removes `.env*` at any depth, tests, docs and test-only files (`*.test.ts`, `test-support.ts`, `db/test-db.ts`; nothing at runtime imports them). The runtime still ships whole app and workspace-package directories (sources, manifests, tsconfig); narrowing further would need a staging step, which isn't worth it yet.
- **Postgres healthcheck uses TCP** (`pg_isready -h 127.0.0.1`): the pg18 init server listens only on the Unix socket, so a socket check can pass before the real server is up.
- **Docker Engine 28+ is recommended** (README): older engines can expose `127.0.0.1`-published ports to hosts on the same L2 network. Postgres and Redis stay published because the dev workflow uses host ports.
- CI has a `docker` job running `scripts/compose-smoke.sh`: healthchecks, not sleeps; the key is masked with `::add-mask::`; logs are dumped on failure; `down -v` at the end.
### Alternatives
- **A Dockerfile per app:** simpler to read, but duplicates the install stage and the pnpm pin. Rejected while there are two apps and one lockfile; split when apps need different bases or build contexts.
- **Compile with `tsc` to `dist/`:** smaller attack surface and slightly faster boot, but a second code path that differs from dev and tests. Revisit if Node's type stripping becomes a problem (non-erasable syntax, `node_modules` workspace deps) or startup time matters.
- **Fixed demo key (migration or env):** a documented key is convenient but is a standing credential in every clone. Rejected for anything beyond localhost; fine for a throwaway demo stack.
- **Manual command (`docker compose run seed` / `pnpm admin key:create`):** no key churn, but one more step before the first request. Revisit if the per-`up` key churn is annoying, or move to an idempotent bootstrap with a stable key from an env var.
### Consequences
Images are about 260 MB (mostly the Node base). The seed key changes on every `up`. Redis runs but is unused until Week 2. Compose is for local use: Render/Koyeb deploys use the `gateway` target with real env.

## ADR-028: Ship #1 deployment: Render Blueprint (virginia) + Neon direct connection, admin API off in prod
- Status: Accepted · Date: 2026-12-01 · Supersedes the region part of ADR-017 · The "admin API off in production" rule is amended by ADR-044 (the token-based API stays off; a GitHub session reaches it)
### Decision
- **Render free web service `gatekeeper-gateway`**, declared in a committed `render.yaml` Blueprint: `runtime: docker`, region `virginia`, `healthCheckPath: /healthz`, `autoDeployTrigger: checksPass`. Render builds the Dockerfile's last stage, so `gateway` is now the final stage (the compose `target:` settings are unaffected) and it sets `HOST=0.0.0.0`; Render injects `PORT`.
- **Neon Postgres in AWS us-east-1, direct connection** (host without `-pooler`), same region as Render virginia. `DATABASE_POOL_MAX=5` for the free compute. The URL ends in `?sslmode=verify-full`: `pg` 8.23 / `pg-connection-string` 2.14 parse `require` as `verify-full` too (empty `ssl: {}` options, so Node's default `rejectUnauthorized: true` against the system CAs) but emit a deprecation warning, and `channel_binding=require` is parsed and ignored (channel binding is opt-in via `enableChannelBinding`, which we don't set). No code change was needed.
- **Admin API off in production:** `ADMIN_TOKEN` is not set, so `/admin/*` answers 404. Tenants and keys come from `pnpm admin tenant:create` / `key:create` run locally with `DATABASE_URL` pointing at Neon. The dashboard will use GitHub OAuth (ADR-016).
- **Groq only** in production (`GROQ_API_KEY`, `sync: false`); no mock or Ollama.
### Alternatives
- **Neon pooler:** PgBouncer in transaction mode breaks session advisory locks (migrations, `ensure_partitions`) and startup parameters (`statement_timeout`, `application_name`). Rejected; our own pool is small anyway.
- **Singapore (ADR-017):** closest to the owner, but the Groq API and most reviewers are US-side. Virginia keeps Render, Neon and (later) Upstash in one region; the owner's own latency is not the metric.
- **Dashboard-only configuration:** quick, but not reviewable or reproducible. The Blueprint is the source of truth.
- **Auto-deploy on every commit:** can ship a commit whose CI is red. `checksPass` waits for the checks.
- **Admin API on:** a standing admin token on a public service for a convenience a local CLI already provides. Revisit when the dashboard needs tenant management (behind OAuth).
### Consequences
Cold starts (spin-down after 15 minutes idle, about a minute to wake), a single replica and Neon free-tier limits are listed in LIMITATIONS. Secrets live only in Render's dashboard.
### Revisit when
Uptime matters (paid instance) or Upstash lands (Week 2; add its URL to the Blueprint).

## ADR-029: Provider translation at the adapter boundary; Anthropic mapping
- Status: Accepted · Date: 2026-12-29
### Context
Clients speak the OpenAI format. Anthropic's Messages API has a different request shape (top-level `system`, content blocks, `tool_use`) and typed SSE events. Something has to translate, and it must keep TTFT.
### Decision
- Every `ProviderAdapter` (`chat()`, optional `embeddings()`) takes an OpenAI-format body and returns an OpenAI-format response. The gateway pipeline never sees a provider-native shape.
- OpenAI-compatible providers stay raw byte passthrough (ADR-023). Anthropic is re-serialised event by event as it arrives, so TTFT is preserved. It reuses `SseParser` from `@gatekeeper/sse-proxy`.
- **Request:** `system`/`developer` messages → top-level `system` (joined with `\n\n`); `image_url` `data:` URL → base64 image block, http(s) URL → URL image block, any other part type → local 400; assistant `tool_calls` → `tool_use` (invalid JSON arguments → local 400); `role:"tool"` → `tool_result` in a user turn; same-role turns are merged (Anthropic needs alternation) with `tool_result` blocks first; `tools[].function` → `{name, description, input_schema}`; `tool_choice` auto/none/required/`{function}` → auto/none/any/tool, and `parallel_tool_calls:false` → `disable_parallel_tool_use` (dropped when there are no tools); `max_completion_tokens` wins over `max_tokens` (fallback 1024; the gateway always sets one); `stop` → `stop_sequences`; `temperature` clamped to [0,1]; `top_p` passed; `user` → `metadata.user_id`.
- **Dropped parameters** (exported as `DROPPED_OPENAI_PARAMS`): `logprobs`, `top_logprobs`, `presence_penalty`, `frequency_penalty`, `logit_bias`, `seed`, `response_format`, `n`, `functions`, `function_call`, `modalities`, `audio`, `store`, `prediction`, `service_tier`. `stream_options` is consumed locally. Because `response_format` is dropped, Anthropic models have no `json` capability and are never picked for JSON requests.
- **Response:** text blocks are concatenated (null if none); `tool_use` → `tool_calls`; thinking blocks are dropped. Stop reasons: `end_turn`/`stop_sequence`/`pause_turn`/unknown → `stop`; `max_tokens`/`model_context_window_exceeded` → `length`; `tool_use` → `tool_calls`; `refusal` → `content_filter`. `prompt_tokens = input + cache_read + cache_creation`, `cached_tokens = cache_read`. The id is `chatcmpl-<msgid>`.
- **Stream:** `message_start` → role chunk; `tool_use` block → `tool_calls[{index:k}]` with a running tool index; `input_json_delta` → argument fragments (a tool_use with no deltas emits its initial `input`, or `{}`, at `content_block_stop`); `message_delta` → finish chunk; `message_stop` → usage-only chunk (`choices:[]`) only when `include_usage` was set, then `[DONE]`. `ping` and thinking deltas are ignored. An error event becomes an OpenAI-shaped error event with no `[DONE]`; a missing `message_stop` gives `upstream_stream_truncated`; bad JSON gives `upstream_bad_event`. The 30 s idle timeout applies to raw upstream reads, so pings count as activity.
- Status 529 (overloaded) is retryable (ADR-030).
- The adapter is fixture-only: there is no Anthropic key (ADR-018).
### Alternatives
- **Translate in the gateway pipeline:** couples the pipeline to every provider's shape and makes the "packages must not import apps" boundary pointless. Rejected.
- **An internal canonical format:** a third shape to maintain and test, with two translations per provider. Rejected; OpenAI is already the canonical external format.
- **Clients speak Anthropic for Anthropic models:** breaks the drop-in OpenAI-SDK requirement.
- **A third-party SDK or translation library:** hides the core learning goal and adds a dependency; the mapping is small.
### Consequences
Anthropic streams are re-serialised (a little CPU per event, no added buffering). Unsupported parameters are silently dropped, which is documented in the package README and LIMITATIONS. Translation bugs can only be found with fixtures until a real key exists.
### Revisit when
An Anthropic key is available (run the live compat test), or clients depend on a dropped parameter.

## ADR-030: Retries, breaker and fallback: parameters and commit point
- Status: Accepted · Date: 2026-12-29 · Makes [ADR-013](#adr-013-resilience--retries-per-replica-breaker-fallback-before-first-byte) concrete
### Context
ADR-013 fixed the shape (2 retries, per-provider breaker, fallback before the first byte). Week 2 needs real numbers and a precise definition of "before the first byte" for streams.
### Decision
- **Retries** (`withRetries`, in `packages/providers`): `RETRY_MAX=2` (3 calls per candidate), `RETRY_BASE_MS=200`, `RETRY_CAP_MS=2000`. Wait before retry *n* is `random() × min(cap, base × 2^(n-1))` (full jitter), raised to `Retry-After` when that is longer. If the wait would pass the deadline the last error is returned; no attempt starts after the deadline. The sleep is abortable. `UPSTREAM_DEADLINE_MS=60000` bounds *starting* attempts across retries and fallbacks.
- **Retryable:** network error, timeout, HTTP 408, 409, 425, 429, 500, 502, 503, 504, 529. Never retried: 400, 401, 403, 404, 413, 422 and other 4xx. An abort stops immediately.
- **Breaker** (hand-written, per provider, per replica, in memory): opens after `BREAKER_FAILURES=5` counted failures within `BREAKER_WINDOW_MS=30000`; after `BREAKER_COOLDOWN_MS=15000` it is half-open and allows exactly one probe. Probe success closes it; probe failure re-opens with a fresh cooldown; a non-counting outcome only frees the probe slot. Counted failures: network, timeout, 429, 5xx (incl. 529). 4xx and aborts are not counted.
- **A fresh breaker permit per real call.** Permits make stale results harmless (only failures while closed count, only the live probe permit moves half-open). A retry never rides on an earlier permit; if the breaker denies a retry mid-candidate, the candidate's last real failure is kept as the error. **Client aborts are never counted:** the outcome is `ignored` and the permit released.
- **Fallback** (`shouldFallback`): network, timeout, 401, 403, 404, 408, 409, 425, 429 and ≥500 move to the next candidate (401/403/404 mean *this provider's* key or model is misconfigured, not that the request is bad). Never for 400, 413, 422 or aborts. At most `MAX_CANDIDATES=4`.
- **An attempt includes the pre-commit stream.** For `stream:true`, an attempt does not end at the response headers; it ends when the first client-visible event is read. Committing events: a content/reasoning/tool_call delta, a `finish_reason` chunk, `[DONE]`, or a usage-only chunk the client asked for. **Role-only chunks do not commit** and are buffered, so a provider that sends a role chunk and then dies still falls back. A usage-only chunk the client did not ask for is held (latest only); comments and heartbeats are dropped before commit. An error event before output, an empty 200 stream and non-JSON data all count as network errors (retryable). A non-stream attempt includes reading and JSON-checking the whole body.
- **Pre-commit buffer cap:** `MAX_PENDING_CHARS = 64 KiB`. Exceeding it throws a 413 `UpstreamError`, which is neither retried nor failed over (surfaces as 502).
- After commit there is no fallback: the client gets an `upstream_stream_error` event and the stream closes.
- `attempts` in the usage row is the number of real upstream calls; `fallback` is true when the served candidate index is > 0; `route` is what the client asked for. Responses carry `x-gatekeeper-provider` and `x-gatekeeper-model` (the public id actually served).
- If every candidate is skipped by an open breaker: 503 `all_providers_unavailable` with `retry-after: 1`.
- **Error mapping** when nothing serves: timeout → 504 `upstream_timeout`; network → 502 `upstream_error`; 400/422 → 400 `upstream_invalid_request` (sanitised); 401/403 → 502 `upstream_auth_error`; 404 → 502 `upstream_model_not_found`; 429 → 503 `upstream_rate_limited` (retry-after forwarded); other → 502 `upstream_error`; abort → 499 `client_closed_request`.
### Alternatives
- **`opossum`:** as in ADR-013, hand-written for the learning goal and to get permit semantics.
- **Breaker state in Redis (shared):** one view across replicas, but every call depends on Redis and the breaker must work when Redis is down. Rejected; per-replica opens are fast enough.
- **Retrying 401/403/404:** the same key hits the same answer. Rejected for retries; allowed for fallback only.
- **Commit on the first byte, whatever it is:** simpler, but a role chunk followed by a failure would give the client a dead stream with no fallback. Rejected.
- **Unbounded pre-commit buffering:** a slow-to-start provider could pin memory. The 64 KiB cap bounds it.
- **Counting client aborts as failures:** a flaky client would open the breaker for everyone. Rejected.
- **Hedged requests:** doubles spend for tail latency; out of scope.
### Consequences
Worst case for one request is 4 candidates × 3 calls inside the 60 s start deadline. SDK retries stack on top (LIMITATIONS). Breaker state resets on restart.
### Revisit when
Per-replica breakers cause visible flapping with many replicas (→ shared state), or hedging is wanted for tail latency.

## ADR-031: Routing: plans, aliases and tiers
- Status: Accepted · Date: 2026-12-29
### Context
Aliases (`gk/cheap`, `gk/fast`, `gk/smart`) must resolve through a policy that respects cost, latency, capability and the tenant's tier, and explicit models should still survive a provider outage.
### Decision
- **Plans are code** (`plans.ts`, keyed by `tenants.plan`):

| Plan | default `max_tokens` | max `max_tokens` | Tiers |
|---|---|---|---|
| free | 1024 | 4096 | small |
| demo | 512 | 1024 | small |
| pro | 2048 | 16384 | small, large |
| internal | 4096 | 32768 | small, large |

- `max_completion_tokens` wins over `max_tokens`; the value must be a positive integer ≤ the plan max, else 400 `invalid_request_body` (`param: max_tokens`). Absent or null → the plan default is both reserved and sent upstream (ADR-019).
- **Model metadata** (`models.ts`): tier plus capabilities (tools, json, vision). Small: `mockb/mock-small`, `groq/openai/gpt-oss-20b`, `gemini/gemini-3.1-flash-lite`, `anthropic/claude-haiku-5-5`. Large: `mockb/mock-large`, `groq/openai/gpt-oss-120b`, `gemini/gemini-3.8-flash`, `anthropic/claude-sonnet-5-6`. Anthropic has no `json`; Groq has no vision; unknown models are small with no capabilities. Needs (tools, `response_format` json, image parts) are read from the request body.
- **Aliases** appear in `/v1/models` (`owned_by: gatekeeper`) when a chat model exists. `gk/cheap`: capable, allowed chat models by blended price (input + output micros per Mtok). `gk/fast`: by per-replica EWMA of time-to-first-byte (alpha 0.2, updated on successful attempts), unknown last, ties by price. **`gk/smart` is strict:** if the plan allows any capable large model, only large models are candidates; small ones only when the plan has none (free, demo).
- **Explicit model:** candidates are `[requested]` plus same-tier models on *other providers* that satisfy the request's needs and the plan, cheapest first. The requested model is never capability-filtered (the client asked for it). **Fallback is on by default;** the request header `x-gatekeeper-fallback: off` pins the request to the requested model.
- **Errors:** 404 `model_not_found`; 400 `model_not_chat`; 403 `model_not_allowed` (`permission_error`; tier not on the plan); 400 `no_capable_model` (alias with no candidate).
- Prices come from migration 0004 plus earlier rows; a missing price sorts last, and the boot guard refuses unpriced catalogue models.
### Alternatives
- **Plans in the database:** a migration and an admin surface for four rows that change with releases. Revisit when tenants need custom limits.
- **A tier chosen per request:** lets a free tenant ask for the expensive model; the plan decides instead.
- **Weighted or cost-aware routers:** hard to explain and test; sorting by one key is predictable.
- **Fixed fallback chains per model:** stale as the catalogue changes; derived chains stay consistent.
- **Cross-tier fallback for explicit models:** silently changes quality and cost. Rejected.
- **Opt-in fallback for explicit models:** safer for model purity, but a pinned model then has no outage protection, which is the product's point. The header is the opt-out.
- **Shared EWMA in Redis:** a Redis call on the routing path. Rejected; per-replica EWMA is cheap and good enough.
### Consequences
An explicit request can be served by a different (same-tier, cheaper-first) model, visible in `x-gatekeeper-model` and `fallback=true`, and the budget reserve is the max over all candidates (ADR-033). `gk/smart` can cost more than a client expects on `pro`. The response body's `model` is not rewritten; the header carries the public id.
### Revisit when
Tenants need custom plans, or EWMA divergence between replicas matters.

## ADR-032: Embeddings: no cross-model fallback; Gemini at 768 dimensions
- Status: Accepted · Date: 2026-12-29
### Context
`POST /v1/embeddings` is needed by later RAG projects. Embedding vectors from different models live in different spaces and dimensions.
### Decision
- Accepts `model` (string), `input` (non-empty string, array of strings, array of ints, or array of int arrays), `encoding_format` float|base64 and `dimensions` (int ≥ 1). Only `kind: embedding` models resolve: unknown → 404 `model_not_found`; a chat model, or a provider without `embeddings()` (Anthropic) → 400 `model_not_embedding`. Chat requests for an embedding model give 400 `model_not_chat`.
- Embeddings get auth, rate limit and budget admission (reserve = estimated input tokens × input price, no output), retries and the per-provider breaker, but **no routing and no cross-model fallback**. If the model's provider is down, the client gets the error (503 `all_providers_unavailable` when the breaker is open).
- **Gemini** requests get `dimensions: 768` when the client sends none (`GEMINI_DEFAULT_DIMENSIONS=768`), matching the 768-dim `semantic_cache.embedding` column (ADR-011). An explicit value is kept.
- Usage rows: `output_tokens` 0, input from `usage.prompt_tokens` (else `total_tokens`), `route` = requested model, `fallback` false. Responses carry `x-gatekeeper-provider`, `x-gatekeeper-model` and `x-ratelimit-*`. Not cached.
- Catalogue: `MOCK_EMBEDDING_MODELS=mock-embed`, `GEMINI_EMBEDDING_MODELS=gemini-embedding-001`, `OLLAMA_EMBEDDING_MODELS=nomic-embed-text`. The mock-provider serves deterministic, hash-seeded, unit-length vectors (768 dims by default) with the same fault knobs.
### Alternatives
- **Fallback to another embedding model:** mixes vector spaces in one index and silently corrupts search. Rejected.
- **Re-embedding or normalising across models:** impossible without the source text per model, and spaces are not comparable.
- **Truncating dimensions to match:** only valid for Matryoshka-trained models, and still a different space.
### Consequences
An embedding outage is visible to the client instead of hidden. Clients choosing a model own the dimension contract.
### Revisit when
A second embedding model is indexed in parallel (new column and re-embedding, as ADR-011 requires).

## ADR-033: Rate limiter and budgets: Lua, fixed point, rebuild, degraded mode
- Status: Accepted · Date: 2026-12-29 · Refines ADR-007 and ADR-009
### Context
Limits and monthly budgets must stay exact with 3 replicas, survive Redis loss, and not depend on any replica's clock.
### Decision
- **Keys and hash tags:** bucket `gk:{t:<tenant>}:rl:<keyId>` (hash `tokens`, `ts_ms`; TTL = time to full refill + 1 s, minimum 60 s); spend `gk:{t:<tenant>}:spend:<YYYYMM>` (integer micros, TTL ≈ 35 days); sliding window `gk:{<scope>}:sw:<name>` (hash `w`, `cur`, `prev`; TTL 2× window). The `{t:<tenant>}` tag keeps a tenant's bucket and spend in one slot so one script can touch both. Ids may not contain braces or whitespace.
- **Time:** the script reads Redis `TIME`; replicas' clocks are never used. The saved timestamp is `max(previous, now)`.
- **Fixed point:** 1 token = 60000 units, so a refill is exactly `elapsed_ms × rpm` units with no rounding. `LocalBucket` uses the same arithmetic and returns identical decisions. rpm, burst and cost must be integers; burst and cost ≤ 2^53/60000.
- **`admit.lua` order:** validate everything (no writes); a missing spend key returns `missing_spend` (−1) and changes nothing; refill; `tokens < cost` → deny `rate`; `spent + reserve > budget` → deny `budget`; only then `HSET`, `PEXPIRE`, `INCRBY`, `EXPIRE`. So a rate-limited request burns no budget and a budget-denied request burns no token. It returns `{code, reason, remaining, retry_after_ms, reset_ms, spent_after}`.
- **`reconcile.lua`** applies a signed delta and returns the new total, or nil when the key is missing (never creates a key from a delta, which would hide the rebuild).
- **Rebuild:** on `missing_spend` the gateway sums the month from Postgres `usage`, seeds with `SET NX EX` (a concurrent seeder wins), drops queued deltas for that tenant and month (Postgres already has those rows), and retries admit once. Rebuilds are single-flight per key.
- **Reserve then reconcile:** the reserve is `ceil(prompt_tokens × input_price + max_tokens × output_price)`, **maximised over all candidates** (a fallback may switch model); cached-input discounts are ignored; a missing price counts as 0 (the boot guard prevents it). Prompt tokens are a `chars/4` estimate plus images and tools JSON. Embeddings reserve the prompt estimate only. `settle(reservation, actual)` applies `actual − reserved`; a failed request releases the whole reservation.
- **Settlement placement:** `onUsageRecorded` runs exactly once per authenticated request, from the usage emit. Settlement is **order-independent**: it happens when both the reservation and the cost are known, whichever comes last. If the client left while admission was still running, the reservation is returned with 0 and the request ends with 499 `client_closed_request`; the disconnect listener is registered before admission.
- **Month key** comes from the request-start timestamp (`scope.ts`), so a request never straddles two months; reconcile uses the reserved month. The budget 429's `Retry-After` is the seconds to the next UTC month (≥ 1).
- **Local and degraded mode:** used when `REDIS_URL` is unset (`disabled`, boot warning `redis_disabled`) or Redis is down, a call fails or times out (`degraded`). A `LocalBucket` per key at `max(1, floor(rpm / GATEWAY_REPLICAS))` and `max(1, floor(burst / GATEWAY_REPLICAS))`. The budget check is last-known spend plus local in-flight reservations; the baseline comes from Postgres, retried at most every 5 s, and until it is known the view is provisional (`local actual + in-flight`, may under-count). Caches are skipped (ADR-009). A local reservation never reached Redis, so settling sends Redis the full actual cost.
- **Replay queue:** reconcile deltas are coalesced per tenant and month, bounded at 10,000 (drop-oldest with a warning).
- **Recovery:** a `ready` event or a 2 s maintenance timer starts a single-flight `recover()`: `ping`, then drain the replay queue, and only then mark healthy. A recovered replica therefore never admits against a counter missing its own earlier spend. Local in-flight reservations at the handoff were never seen by Redis, so they are ignored for as long as those requests run (seconds).
- **ioredis:** `lazyConnect`, `enableOfflineQueue:false`, `autoResendUnfulfilledCommands:false`, `maxRetriesPerRequest:1`, `commandTimeout=REDIS_COMMAND_TIMEOUT_MS` (100), `connectTimeout` 2000, retry `min(times×200, 2000)`.
- **Ambiguous timeouts are fail-closed:** a timed-out admit or reconcile may or may not have run. No reservation ids are used, so spend may be over-counted until the next rebuild; a timed-out reconcile may double-apply or lose a delta.
- **429 shapes:** rate → `rate_limit_error` / `rate_limit_exceeded`; budget → `insufficient_quota` / `budget_exceeded`. Both carry `retry-after` (integer seconds, ceil, ≥ 1) and `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` (≥ 0), `x-ratelimit-reset-requests` (e.g. `1.5s`). The same three headers are on success responses, streamed and not. Rejected requests get a usage row (`rejected`, 429).
- `/readyz` reports `redis: ok|degraded|disabled` informationally and never fails on Redis; Redis errors never reach the client.
- The sliding-window script is implemented and tested but not wired until Week 4 (per-IP demo limit).
### Alternatives
- **Postgres ledger on the hot path:** exact but adds a write and a lock per request, against the overhead budget.
- **Post-hoc budget check:** concurrent requests overspend by their combined cost. Rejected (ADR-007).
- **Reservation ids for idempotent reconcile:** removes the double-apply window but needs per-request state in Redis and a sweeper. Rejected; fail-closed over-count is bounded and self-heals.
- **Fail-open or fail-closed when Redis is down:** ADR-009 chose hybrid.
- **Bare `INCRBY` reconcile:** recreates an expired key from a delta and under-counts. Rejected.
- **Each replica's own clock:** skew breaks refill. Rejected; `TIME` in the script.
- **Float tokens:** drift and replica/local divergence. Rejected for integer units.
- **Sliding-window log, GCRA:** see ADR-007; the sliding window counter exists for per-IP limits.
### Consequences
Tested concurrency: 200 parallel admits on burst 10 allow exactly 10; 50 reserves of 30 on budget 1000 allow exactly 33 (spend 990). Small accuracy windows are listed in LIMITATIONS (usage rows batched for ~1 s at rebuild, local in-flight at handoff, ambiguous timeouts). Budget changes reach the limiter through the 30 s auth cache (ADR-015).
### Revisit when
Redis Cluster is used (slot placement of the tag) or billing needs exact reconciliation (→ reservation ids).

## ADR-034: Exact cache: canonical raw request, tenant-scoped Redis key
- Status: Accepted · Date: 2026-12-29 · Refines ADR-012
### Context
Identical requests should cost $0 and skip the provider, but a cache that serves a stale, wrong-model or other tenant's answer is worse than none.
### Decision
- **Key:** `gk:{t:<tenant>}:c:<sha256>`. The hash covers the canonical JSON (recursively sorted keys, `undefined` dropped) of the request body **minus** `model, stream, stream_options, user, metadata, store, service_tier`, **plus** `tenantId`, the **resolved public model id** of the first routed candidate, and the masking mode (`gk_pii_masking`, so `PII_MASKING=on` and `off` never share entries). The body has the effective `max_tokens` (ADR-019) filled in. A message whose `content` is an array with exactly one plain text part is normalised to the string; multi-part arrays keep their part boundaries (masking scans each part separately). No trimming, no lowercasing: a different string is a different prompt. The `{t:<tenant>}` tag follows ADR-033.
- **Raw, not masked:** the key is built from the raw request, so two prompts that differ only in an email never share an answer (ADR-036).
- **Eligibility** (`eligibility()`): not `x-gatekeeper-cache: no-store`; tenant `cache_exact` on; Redis present and not degraded (ADR-009); `temperature` present and ≤ `CACHE_MAX_TEMPERATURE` (0.2); no `tools`, `functions`, `tool_choice` or `function_call`; no `logprobs`/`top_logprobs`; `n` not above 1. **A missing temperature means bypass**: the provider default is about 1.0, which is not deterministic enough to replay.
- **What is stored** (`CacheEntry` v1, zod-validated on every read): upstream `model`, `content`, `finish_reason: "stop"`, original prompt/completion token counts, `system_fingerprint`, `provider`, `public_model`. Stored only when the answer has exactly one choice, `finish_reason` is `stop`, content is a non-empty string, and there are no tool calls, function call or refusal. **Reasoning text is not stored**: it is provider-internal, large, and a hit has no use for it.
- **Size and lifetime:** entries over `CACHE_MAX_ENTRY_BYTES` (64 KiB) are not stored; a stream stops accumulating once it passes the cap. TTL `CACHE_EXACT_TTL_S` (24 h).
- **Lookup vs store model:** lookup uses `candidates[0].publicId`; the store uses the model that actually served. A fallback answer is therefore only replayed when that same model would be chosen first again.
- A hit is returned as JSON, or as an SSE replay (role chunk, one content chunk, finish chunk, optional usage chunk only when the client asked for `include_usage`, `[DONE]`).
### Alternatives
- **Key from the masked prompt:** more hits, but two prompts that differ only in PII values would share an answer. Rejected (ADR-012).
- **Key on the alias the client sent (`gk/cheap`):** the alias resolves to different models over time. Rejected; the resolved model is in the key.
- **Cache missing-temperature requests:** more hits, but sampling at 1.0 makes the cached answer one random draw. Rejected.
- **Store tool calls, refusals, `length`/`content_filter` finishes or multi-choice answers:** replay semantics get murky (partial or policy outputs). Rejected.
- **Store reasoning text:** large and not part of the answer contract. Rejected.
- **Singleflight for identical concurrent misses:** one Redis lock round trip per miss. Rejected; documented in LIMITATIONS.
- **Compress entries:** CPU on the hot path for a 64 KiB cap. Not done.
### Consequences
Cross-tenant sharing is structurally impossible (tenant in key and hash tag). Hit rate depends on clients sending the same bytes. A stale answer can live up to 24 h; clients can send `no-store`.
### Revisit when
Hit rates are low because of trivially different requests (add safe normalisation), or Redis Cluster is used.

## ADR-035: Semantic cache: pgvector HNSW, filtered, no prompt text stored
- Status: Accepted · Date: 2026-12-29 · Refines ADR-005, ADR-011 and ADR-012
### Context
Paraphrased questions should hit the cache, but similarity is not equivalence: a wrong hit serves a wrong answer. Postgres already holds the vectors (ADR-005), and a pgvector HNSW index with a tenant filter has a known pitfall.
### Decision
- **Table `semantic_cache`** (migration `0005`): `tenant_id`, `model`, `context_hash` (bytea, SHA-256), `embedding_model`, `embedding vector(768)`, `response jsonb`, `hits`, `created_at`, `expires_at`; HNSW `vector_cosine_ops` index, btree on `(tenant_id, model, context_hash, embedding_model)` and on `expires_at`. **This deviates from the original plan:** `context_hash` replaces `sys_hash` (it also covers sampling params, `response_format` and `max_tokens`, because those change the answer), and **there is no `masked_prompt` column**: no prompt text is ever stored (privacy; debuggability lost on purpose).
- **Lookup filter:** `tenant_id`, `model`, `context_hash`, `embedding_model`, `expires_at > now()`, and distance within `1 - threshold`. `context_hash` is the hash of the body without the user message.
- **HNSW filter pitfall:** HNSW returns the `ef_search` nearest rows of the whole table and filters afterwards, so another tenant's nearer rows can hide this tenant's match. Each lookup runs in a transaction with `SET LOCAL hnsw.iterative_scan = relaxed_order` and `hnsw.ef_search = 100` (pgvector ≥ 0.8). `relaxed_order` can return slightly out-of-order rows, so the candidates (`LIMIT 10`) sit in a `MATERIALIZED` CTE and are **re-sorted exactly** before taking the nearest. An integration test with 300 nearer rows of another tenant fails if iterative scan is off.
- **Threshold 0.95** cosine (`SEMCACHE_THRESHOLD`); amended by ADR-041: the default became **0.92**, then **0.98** with native embeddings (ADR-047), from the paraphrase eval (0.95 gave a 4% hit rate; 0.90 gave a real wrong hit).
- **Deadlines:** embed timeout 1000 ms (`SEMCACHE_EMBED_TIMEOUT_MS`; was 80 ms in ADR-011, amended by ADR-041) and a 100 ms lookup deadline (`SEMCACHE_LOOKUP_TIMEOUT_MS`). The lookup transaction also sets `statement_timeout`, and a connection that exceeded the deadline is destroyed instead of returned to the pool, so a stalled Postgres cannot block requests or poison the pool.
- **Eligible requests:** all exact-cache rules (ADR-034) plus: tenant `cache_semantic` on, no PII detected (ADR-036), and a **single-turn plain-text** shape: `[system|developer]? + one user message` with one text part. **A message with any field besides `role` and `content` (for example `name`) makes the request ineligible**, because the context hash would otherwise ignore it. Only the user message text is embedded.
- **Store:** after a successful miss, in the background; if the lookup embed timed out, the store embeds again (2 s timeout) off the response path. `recordHit` is fire-and-forget.
- **Lifetime:** `SEMCACHE_TTL_S` 7 days; expired rows are ignored by lookups and purged by a daily timer in batches of 1000.
- **Embedding model fixed at 768 dims** (ADR-011/032); a different model or width needs a new column and re-embedding. Rows carry `embedding_model`, so a model change simply misses.
### Alternatives
- **Store the masked prompt for debugging:** privacy risk for a cache that outlives requests. Rejected.
- **Pre-filter by partition per tenant or one table per tenant:** operational weight. Rejected; iterative scan plus an exact re-sort is enough at this scale.
- **Trust `relaxed_order` as is:** can return a farther row first. Rejected for the exact re-sort.
- **Multi-turn semantic caching:** needs the whole conversation embedded; hit rate collapses. Rejected.
- **A lower threshold (0.90):** more hits, more wrong hits. Left to the eval.
- **A separate vector store (Qdrant, Redis vector search):** a new service (ADR-005).
### Consequences
Semantic hits cost one embedding call (about the embed latency) before the lookup, reported separately from core overhead. Rows can only be inspected by id and metadata.
### Revisit when
The eval shows a wrong-hit rate above what the README should publish, the embed p95 from Render is well above 1000 ms, or a tenant needs multi-turn caching.

## ADR-036: PII masking: reversible placeholders, streaming restorer, cache interplay
- Status: Accepted · Date: 2026-12-29 · Refines ADR-012
### Context
Prompts may contain cards, ID numbers, emails, phones and secrets that must not reach a provider, yet the answer should still read naturally and caches must not leak raw values.
### Decision
- **Detection** (`packages/pii-scrub`, regex plus checksums): `SECRET` (known key prefixes, JWT, PEM), `CARD` (Luhn), `AADHAAR` (Verhoeff), `PAN`, `EMAIL`, `PHONE`. Overlaps keep the longer span; ties by priority `SECRET > CARD > AADHAAR > PAN > EMAIL > PHONE`. Linear-time patterns.
- **Reversible placeholders:** one `PiiSession` per request issues `<TYPE_n>`, numbered per type by first appearance; the same value reuses its placeholder, so the same raw request always yields the same masked text. Literal placeholder-looking text already in the input is reserved so numbering skips it. `restore` replaces only placeholders the session issued. Text parts of every role are masked; tool-call arguments and images are not scanned.
- **Streaming restorer:** one per choice and field (`content`, `reasoning`, `reasoning_content`). It holds back only a trailing fragment that could still become an issued placeholder, so ordinary text is forwarded immediately and TTFT is unaffected. Held text is flushed before the finish chunk (the chunk is split so text precedes `finish_reason`) and before `[DONE]`. When the session issued nothing, upstream bytes are forwarded untouched; otherwise events are re-serialised.
- **Detection runs even when `PII_MASKING=off`.** Off means "send raw to the provider and do not restore", but the cache policy still needs to know PII is present, so the semantic cache is skipped and the masking mode is part of the exact key.
- **Cache interplay (refines ADR-012):** the exact key uses the **raw** prompt; the stored entry holds the provider's **masked** content; on a hit, placeholders are restored with the current request's session (same raw request, same numbering). PII prompts never use the semantic cache. **A cache gate refuses to store a response whose own text contains raw PII** (the provider may echo a value it should not have), judged on the text the session did not issue.
- **JSON-safe restore:** when `response_format` is `json_object`/`json_schema` and the content parses, restoration happens on the parsed string values and the result is re-serialised, so a raw value with quotes or newlines cannot break the JSON. Streams are restored as plain text (not JSON-aware).
- **Output leak check:** non-stream output is scanned for PII the session did not issue; the result is a warning log with counts per type, never values. It does not alter or block the response.
- Only `maskMessages` text is masked; `/v1/embeddings` input is not (documented limitation).
### Alternatives
- **Masked-prompt cache keys:** see ADR-034/012.
- **Irreversible redaction (`[REDACTED]`):** simpler, but answers lose meaning and the client cannot get its data back. Rejected.
- **NER model for names and addresses:** accurate but heavy, slow and a new dependency. Rejected for now.
- **Buffer whole streams to restore:** destroys TTFT. Rejected for the rolling buffer.
- **Skip detection when masking is off:** the cache could then store and share raw-PII prompts' answers semantically. Rejected.
- **Block responses that leak PII:** could break legitimate echoes; log-only for now.
### Consequences
Over-masking is possible (a Luhn-valid number, a 10-digit number starting 6–9). Names and addresses are not detected. A model that rewrites or drops a placeholder leaves it unrestored.
### Revisit when
Customers need names/addresses (NER), or leak counts in logs justify enforcement.

## ADR-037: Injection scoring: weighted heuristics, LLM classifier deferred
- Status: Accepted · Date: 2026-12-29
### Context
OWASP LLM01 prompt injection needs a cheap gate on the request path. An LLM classifier would add an upstream call, cost and latency to every request.
### Decision
- **Scorer** (`scoreInjection`): scans the text of every message except `system`/`developer` (user, assistant and tool text, because indirect injection arrives through pasted documents and tool output). The text is normalised (NFKC, lowercase, invisible/bidi characters stripped and counted, simple leetspeak map, spelled-out letters joined, whitespace collapsed), then tested against a table of weighted rules: instruction override (English and six other languages), prompt exfiltration, persona/DAN/mode hijack, removed limits, forged delimiters and role lines, encoded payloads, decode-and-execute, invisible-character smuggling, notes addressed to the AI, exfiltration targets, safety disable. Matching rules combine as `1 − Π(1 − w)`, so several weak signals can cross the threshold while one weak signal cannot.
- **Threshold 0.8** (`INJECTION_THRESHOLD`), action `block` (400 `policy_violation`, usage row `rejected`) or `log` (`INJECTION_ACTION`). Only the score and rule ids are logged, never prompt text. The score is computed on the raw prompt, since masking cannot hide an attack phrase.
- **Measured on the in-repo corpus** (47 attacks, 47 benign near-misses): **89.4% detection (42/47)** and **2.1% false positives (1/47)**; the test asserts at least 85% and at most 5%. Known misses: mild jailbreaks, "sudo mode", a forged `System:` line (single weak rules fall below 0.8).
- **Linear-time regexes:** no nested quantifiers, bounded gaps, input capped at 256 KiB; scoring stays under 1 ms for 4 KB.
- **The LLM classifier is deferred** (the cut line in AGENTS.md). The scorer is a pure function behind one call site, so a classifier can be added for the grey zone.
### Alternatives
- **LLM classifier on every request:** better recall, but an extra paid call and 100s of ms. Deferred.
- **Block on any single match:** a 0.4-weight persona phrase would block benign roleplay prompts. Rejected for weighted combination.
- **Library or hosted guard service:** a new dependency or third party sees prompts. Rejected.
- **Scoring system prompts:** the tenant's own prompt is trusted. Skipped.
### Consequences
Heuristics are evadable; the numbers are on a corpus written alongside the rules (optimistic). A 2.1% false-positive rate means some benign prompts are blocked; `INJECTION_ACTION=log` is the escape hatch.
### Revisit when
A real attack or false positive shows a gap, or the classifier is built.

## ADR-038: `response_format` validation with an interpreting JSON Schema validator
- Status: Accepted · Date: 2026-12-29
### Context
Clients using `response_format` expect valid JSON. Providers sometimes return text that does not match, and the schema is untrusted tenant input.
### Decision
- **Library `@cfworker/json-schema`** (draft 2020-12): it **interprets** the schema. **Ajv was rejected** because it compiles schemas into generated JavaScript, which executes untrusted schema-derived code in the gateway.
- **Scope:** non-stream responses only. `json_object` must parse to a JSON object; `json_schema` is parsed and validated; `text` or absent is skipped.
- **Violation:** `502` `api_error` / `response_format_violation`. **Tokens are still billed** (the provider did the work) and the usage row records the failure; nothing is cached.
- **Skipped, not failed:** schemas over 64 KiB, invalid or malformed schemas (checked against a small meta-schema, because the library ships none), unresolved `$ref`s, refusals and tool calls. A bad tenant schema must not turn good output into a 502. Compiled validators sit in a 100-entry LRU keyed by the schema's SHA-256.
- **No repair or retry.**
- **Validated before store and on hit:** a response that fails is never stored, and a cached entry is served only if it still satisfies this request's `response_format` (otherwise it counts as a miss), judged on the restored text.
### Alternatives
- **Ajv:** faster and complete, but code generation on untrusted input. Rejected.
- **Repair or retry on violation:** hides provider bugs and doubles cost. Rejected.
- **Validate streams:** needs buffering the whole answer, defeating streaming. Not done.
- **Return the invalid output with a warning header:** the client then needs its own validation. Rejected; a clear 502 is honest.
- **Reject invalid schemas with 400:** the provider may support keywords this validator does not. Skipped instead.
### Consequences
The gateway bills a failed answer; clients get a deterministic error code to retry on.
### Revisit when
Providers gain reliable native structured output, or streams need validation.

## ADR-039: Cache failure policy: every cache error is a miss
- Status: Accepted · Date: 2026-12-29 · Refines ADR-009
### Context
Caches are optimisations. They must never fail a request, add unbounded latency, or outlive shutdown.
### Decision
- Any Redis error, invalid stored JSON or schema-invalid entry is a miss (`ExactCache` never throws). Any Postgres error, embedder error or timeout is logged and treated as a miss; the request goes upstream. A pgvector lookup that exceeds 100 ms is abandoned (and its connection discarded).
- The exact cache is skipped while Redis is absent or degraded (ADR-009); the semantic cache needs Postgres and an embedder, otherwise it is off.
- Stores and hit counters are fire-and-forget and never block the response. The cache stage tracks in-flight stores, refuses new ones after `close()`, and shutdown **drains** them for a capped time.
- Every chat response carries `x-gatekeeper-cache`: `hit`, `semantic`, `miss` (consulted, not found) or `bypass` (not consulted), including error responses after admission.
### Alternatives
- **Fail the request when the cache is down:** turns an optimisation into an outage. Rejected.
- **Retry cache calls:** adds latency for a saving. Rejected.
- **Await stores for durability:** adds latency to every miss. Rejected; a lost store is only a future miss.
### Consequences
Cache outages are visible only in logs and the cache header. Stores in flight at a hard kill are lost.
### Revisit when
A metric for cache errors is added to the dashboard.

## ADR-040: A cache hit costs $0 but still consumes a rate-limit token
- Status: Accepted · Date: 2026-12-29 · Refines ADR-033
### Context
Admission (rate limit plus budget reserve) runs before the cache lookup, because the pipeline is auth → limits → guardrails → cache.
### Decision
A hit (and a policy block) goes through the normal usage emit, so the budget reservation is **reconciled to 0** and the usage row has `cost_micros = 0`, `attempts = 0`, `cache = hit|semantic`, tokens equal to the entry's original counts and provider/model from the entry. The request still **consumes one rate-limit token**: the limit protects the gateway as well as providers. "$ saved" is the token counts of cache rows at the model price.
### Alternatives
- **Look up the cache before admission:** hits would be free of limits and budget, but a flood of cacheable requests could still load Redis/Postgres unmetered, and the reserve would need a second path. Rejected.
- **Refund the token on a hit:** extra Lua script and complexity for little benefit. Rejected.
### Consequences
A tenant at its rate limit cannot read from the cache either. A tenant out of budget is refused even for cacheable requests, since the reserve is checked first.
### Revisit when
Product wants "free" cache reads that bypass limits.

## ADR-041: Semantic cache threshold 0.92 and embed timeout 1000 ms, from measurement
- Status: Accepted · Date: 2026-12-29 · Supersedes the 0.95 threshold and the 80 ms embed timeout in ADR-011 and ADR-035 · **The 0.92 threshold is amended by [ADR-047](#adr-047-native-gemini-embeddings-with-semantic_similarity-threshold-098-and-a-reason-in-the-cache-trace)** (now 0.98, native embeddings); the 1000 ms timeout stands. The numbers below are the old OpenAI-compatible-endpoint measurements.
### Context
The paraphrase eval ran with `gemini-embedding-001` at 768 dims on 100 items (100 bases, 100 paraphrases, 100 "near but different" negatives = 200 queries); full sweep in `packages/semcache/eval/results/gemini-embedding-001.json`.

| Threshold | Paraphrase hit rate | Wrong-hit rate | Negative false-hit rate |
|---|---|---|---|
| 0.90 | 21% (22 hits) | 4.5% (1 wrong) | 1% |
| 0.92 | 11% | 0% | 0% |
| 0.95 | 4% | 0% | 0% |
| 0.98 | 1% | 0% | 0% |

The one wrong hit (at 0.90): "…5% annual **simple** interest?" matched the base "…5% annual **compound** interest?" at similarity 0.9197. Embedding latency, a single call from the owner's laptop in India: p50 440 ms, p95 859 ms over 10 calls (not measured from Render, which is likely faster). The Gemini OpenAI-compatible endpoint omits `data[].index`, so the eval client keeps response order.
### Decision
`SEMCACHE_THRESHOLD` defaults to **0.92** and `SEMCACHE_EMBED_TIMEOUT_MS` to **1000**. The lookup deadline stays 100 ms.
### Alternatives
- **Keep 0.95 and 80 ms:** 4% hit rate and an embed call that almost always times out, so the cache is effectively off. Rejected.
- **0.90:** 21% hit rate but a real wrong hit (simple vs compound interest). Rejected.
- **Turn the semantic cache off in production:** loses all semantic savings. Rejected.
- **Native Gemini embed API with `task_type=SEMANTIC_SIMILARITY`:** might raise similarity for true paraphrases. Not done: it needs a native adapter and the OpenAI-compatible endpoint doesn't expose it. A future option.
### Consequences
An eligible miss can add up to about 1 s (the embed timeout) before the provider call, in exchange for skipping the whole LLM call on a hit. The gateway-overhead metric now includes embed time on eligible misses, so report it separately. The 0% wrong-hit rate at 0.92 comes from a small 100-item set and is not a guarantee. The latency was measured from India, not Render.
### Revisit when
Latency is measured from Render; the dataset grows; a different embedding model is used.

## ADR-042: `gk/auto`: heuristic complexity router, no LLM classifier
- Status: Accepted · Date: 2026-12-30 · Extends ADR-031
### Context
`gk/cheap`, `gk/fast` and `gk/smart` make the caller choose. A fourth alias should pick the tier from the prompt itself (easy question → small model, hard one → large model), and the playground wants to show that switch. The decision sits on the request path, so it must cost no extra call.
### Decision
- **Pure function** `complexityOf(messages, needs)` in `apps/gateway/src/routing/auto.ts` returns `{ score (0..1, two decimals), tier, reasons[] }`. Signals are additive, clamped to 1, and read the **last user message** (text parts included; only the first 20,000 characters are scanned):

| Signal (`reason`) | Weight | Fires when |
|---|---|---|
| `long_prompt` / `medium_prompt` | 0.35 / 0.15 | last user message over 1500 / over 600 characters |
| `code` | 0.30 | a code fence, or at least 3 code-like lines |
| `reasoning_keywords` | 0.35 (one) / 0.50 (two or more distinct) | prove/proof, step by step, analyse/analyze/analysis, compare, design, debug, optimise/optimize, trade-off, why, derive, evaluate, architecture, refactor |
| `multi_question` | 0.15 | two or more `?` |
| `long_conversation` | 0.15 | more than 6 messages |
| `needs_tools` | 0.20 | the request carries tools |
| `needs_json` | 0.10 | the request asks for JSON output |

- **Threshold `AUTO_THRESHOLD = 0.5`** (a constant, not an env var): at or above → `large`, below → `small`. One weak signal never reaches it; two signals together do.
- **Routing:** the chosen tier's eligible models first, cheapest first; the other tier follows as the fallback chain; capability and plan filters apply as for every alias; at most 4 candidates. A plan without a large tier gets small models and the reason `plan_small_only`. `gk/auto` is in `ALIASES` and listed by `/v1/models`. The decision (score, tier, reasons) is part of the route stage of the debug trace (ADR-043); it never reaches a normal key's response or the logs.
- Verified locally with mock models: an easy prompt scored 0 → small; a hard prompt scored 0.65 (`reasoning_keywords`, `multi_question`) → large.
### Alternatives
- **LLM classifier** (a cheap model labels each prompt): better recall on odd phrasing, but it adds an upstream call, cost and 100s of ms to every request just to choose a model, and it can itself fail. Rejected (same reasoning as ADR-037).
- **Embedding-based classifier:** needs a trained or labelled reference set and an embed call per request. Rejected for now.
- **Length only:** trivially gameable and misses short hard questions ("prove that…"). Rejected.
- **Threshold as an env var:** invites tuning without a measurement behind it. Kept as a documented constant until there is data.
### Consequences
Free (microseconds, no allocation beyond a few regexes) and explainable (the reasons list says why). It is a heuristic: English keywords only, easy to mislead, and the weights are judgement, not fitted to data.
### Revisit when
Real traffic shows the wrong tier being picked often enough to measure, or a labelled set exists to fit weights or train a classifier.

## ADR-043: Debug trace header and fault injection, `debug_trace` keys only
- Status: Accepted · Date: 2026-12-30 · Implements the `x-gatekeeper-trace` / `x-gatekeeper-fault` items of AGENTS.md
### Context
The playground has to show what each pipeline stage decided, and a demo needs a believable "provider outage". Both are powerful: a trace includes a preview of the user's prompt, and a fault switch could be abused to hurt real traffic.
### Decision
- **`x-gatekeeper-trace`** (response header) exists only when the authenticated key has `debug_trace` (demo and internal plans; the admin API already enforces that). For every other key `createTrace(false)` returns one shared no-op object, so the hot path does no work and no header is produced. The value is a compact JSON array `[{s, ms, d}]` with stages `auth`, `limits`, `guardrails`, `cache`, `route`, `provider`, `output` (the contract and TypeScript types are `apps/gateway/src/trace.ts`; the dashboard copies the types). Durations come from `performance.now()` deltas, rounded to 0.01 ms.
- **At most 4 KB, ASCII only:** non-ASCII characters are escaped as `\uXXXX` so any prompt text is a legal header value; when over the cap the tail is dropped and a `{"s":"truncated","d":{"dropped":n}}` marker is appended.
- **`masked_preview`** (guardrails stage) is the **masked** last user message, first 300 characters (no cut surrogate pairs). It exists **only in this header**: never logged, never stored, never in `usage`. Masking happens first, so the preview shows `<EMAIL_1>`, not the address.
- **When it is sent:** non-stream responses with the final stages; streams at commit time with the stages known then (the provider stage's `ms` is the time to the first client-visible byte, and there is no output stage); error responses after auth (400 policy block with the injection score, 429 with the limiter's reason, 502) carry it too.
- **`x-gatekeeper-fault: provider_down`** is honoured only when `auth.debugTrace` is true; for other keys it is ignored and, like every client header here, never forwarded upstream. Effect: the **first candidate's attempt returns a synthetic `UpstreamError` (HTTP 503) without calling the provider**, retries are skipped for it, and the failure is **not reported to the circuit breaker**. The remaining candidates run normally, so the answer comes from the fallback; the trace outcome is `simulated_503` and the usage row shows `fallback = true`.
- **`server-timing`** (listed in AGENTS.md since Week 1 but never implemented) is now emitted on every chat response, for any key: `gw;dur=<ms>` (total minus upstream) and `upstream;dur=<ms>` when a provider was called. For streams the headers go out with the first byte, so the values are measured up to the commit and carry `desc="to-commit"`. Policy blocks and 429s have no `upstream` entry.
### Alternatives
- **Trace for every key behind a flag:** the preview would put prompt text into a header any proxy may log. Rejected; `debug_trace` is limited to demo/internal plans.
- **Fault injection that really fails the provider (or opens the breaker):** a playground visitor could take a real provider out for every tenant on that replica. Rejected; the fault never touches the provider or the breaker.
- **Fault as a mock-provider setting only:** not available against Groq in production, so the outage scenario could not run in the public demo. Rejected.
- **A separate `/debug` endpoint returning the trace:** a second code path to keep in sync with the real pipeline. Rejected; the trace is recorded by the real stages.
- **Log the trace:** it would persist previews. Rejected.
### Consequences
One header carries the whole explanation, and the trace code is a no-op for normal keys. A 4 KB cap can truncate long candidate lists. A `debug_trace` key must be protected like an admin key (ADR-046 keeps the demo key server-side).
### Revisit when
A dashboard view of stored traces is wanted (would need a retention and privacy design), or more fault types are needed (slow provider, 429).

## ADR-044: Dashboard auth: hand-rolled GitHub OAuth + HMAC session cookie; admin API on in prod via session only
- Status: Accepted · Date: 2026-12-30 · Implements ADR-016 · Amends ADR-028 ("admin API off in production")
### Context
ADR-016 chose GitHub OAuth with a first-party cookie through Vercel's `/api/*` rewrite. The dashboard now needs tenants, keys and stats in production, where `ADMIN_TOKEN` is deliberately unset (ADR-028).
### Decision
- **No new dependency.** `node:crypto` HMAC-SHA256 signs cookies: value = `base64url(JSON payload) + "." + base64url(HMAC(secret, kind + "." + body))`, with a constant-time compare and an `exp` check. `kind` (`session`, `oauth`, `play`) is mixed into the MAC so a cookie of one kind can never be replayed as another. Cookies are parsed by hand (`apps/gateway/src/auth/session.ts`).
- **Flow:** `GET /api/auth/login` → 302 to GitHub with a random `state`, also in a 10-minute signed `gk_oauth_state` cookie. `GET /api/auth/callback` checks the state, exchanges the code and reads `/user` (5 s timeout each, `fetch`), checks the lower-cased login against `ADMIN_GITHUB_LOGINS`, sets `gk_session` and redirects to `DASHBOARD_URL`. Codes, tokens and cookies are never logged; GitHub errors are logged by class name only. `GET /api/auth/me` → `{login}` or 401; `POST /api/auth/logout` clears the cookie.
- **Session cookie:** payload `{login, exp}`, `HttpOnly; SameSite=Lax; Path=/; Max-Age=28800` (8 h), `Secure` when `NODE_ENV=production`. Stateless: any replica accepts it, and nothing is stored. The price: a session cannot be revoked before `exp` except by **rotating `SESSION_SECRET`, which logs everyone out**.
- **Admin routes** (`/admin/*` and the same routes at `/api/admin/*`, plus `/api/stats/*` and `/api/usage`) accept the admin token **or** a valid session. A malformed or wrong `Authorization` header is a 401 even if a cookie is present.
- **In production the token-based admin API stays off** (`ADMIN_TOKEN` unset), and a signed-in allowlisted GitHub user reaches the admin routes through the session only. So there is no standing secret to leak: logins are individual and expire.
- **CSRF** for cookie-authenticated mutations: `SameSite=Lax`, a required `content-type: application/json` (`415` otherwise, since browsers cannot send JSON cross-site without a CORS preflight, which the gateway never approves), and, when an `Origin` header is present, it must equal `DASHBOARD_URL`'s origin (`403 origin_not_allowed`); without `DASHBOARD_URL` the Origin must match the `Host`. The admin token needs none of this (browsers never attach it on their own).
- **Config** (zod, all-or-none): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `ADMIN_GITHUB_LOGINS` together, plus `SESSION_SECRET` (≥ 32 characters) and `DASHBOARD_URL`. Unset → `/api/auth/*` answers 404 and the dashboard says "login not configured".
- **`ADMIN_DEV_LOGIN`** (local development only): `GET /api/auth/login` signs that user in without GitHub. Config validation **refuses to boot** with it unless `NODE_ENV=development`, and it needs `SESSION_SECRET`.
### Alternatives
- **A library (`@fastify/oauth2`, `@fastify/secure-session`, Auth.js):** more code than needed for one provider and one cookie; the learning goal favours the small hand-written flow. Rejected for now.
- **Server-side sessions in Redis/Postgres:** allows revocation, adds a store lookup per admin request and a failure mode. Rejected for 8-hour, allowlisted, low-privilege-count admin use.
- **Admin token pasted into the dashboard:** the token would live in browser memory and be a standing secret. Rejected (ADR-016).
- **`SameSite=None` and CORS:** third-party cookies are blocked by browsers (ADR-016). Rejected; same-origin through the rewrite.
- **Enable `ADMIN_TOKEN` in production too:** a standing secret on a public service. Rejected.
### Consequences
No session revocation or per-session list; secret rotation is the kill switch. Login depends on GitHub being reachable (502 `oauth_upstream_error` otherwise). The OAuth app needs a callback URL per environment (`<gateway>/api/auth/callback`).
### Revisit when
More than a few admins are needed (RBAC, ADR-016), or sessions must be revocable individually.

## ADR-045: Stats API: SQL aggregates over `usage`, one failure predicate, per-row `saved_micros`
- Status: Accepted · Date: 2026-12-30 · Builds on ADR-010 and ADR-025
### Context
The dashboard needs spend per tenant per day, latency percentiles per model, cache mix, errors per provider, fallbacks and "$ saved", plus a request log, without new infrastructure.
### Decision
- **Plain SQL over `usage`** (`apps/gateway/src/routes/stats.ts`), no rollup tables, no migration. Every user-controlled value is a bind parameter; the only interpolated text is a fixed allow-listed fragment. Ranges default to the last 7 days and are capped at 92 days (`400` above); `from`/`to` must be ISO 8601; money is integer micro-dollars returned as numbers (safe below 2^53). Percentiles use `percentile_cont`.
- **Endpoints:** `GET /api/stats/{overview,timeseries,models,providers}` and `GET /api/usage` need a session or admin token; `GET /api/public/stats/{overview,timeseries,models}` need nothing and are **pinned to the demo tenant** (the tenant of `DEMO_API_KEY`; a `tenant` query parameter is ignored), cached 30 s in memory (≤ 200 entries) with `cache-control: public, max-age=30`. Rows never contain prompts or completions (`usage` does not store them).
- **One failure predicate** for every stat and the log filter: `status >= 400`, **or** an `error_code` other than `client_closed_request`. A stream that dies after the first byte is logged as HTTP 200 with an `error_code`, so counting only `status` would hide post-commit failures; a client abort is not a failure. Per-model latency percentiles exclude failed rows and cache hits (hits are free and reflect cache latency, not the provider's).
- **`saved_micros`** = for rows with `cache = hit|semantic`, what the original provider call would have cost, from the row's token counts and the `model_prices` row in force at `ts` (a LATERAL lookup of the latest `effective_from <= ts`; no price → 0). The charge mirrors `pricing/cost.ts` (uncached input, cached input, output) and is **rounded up per row** to whole micros, like billing, so the overview total equals the sum of the timeseries buckets.
- **Request log:** `GET /api/usage?limit&before&tenant&status&cache&provider&from&to`, newest first, keyset pagination on `(ts, id)`: the cursor is `next_before = "<iso>|<id>"`, passed back verbatim as `before`. `status` is an HTTP code or `ok`/`error` (the shared predicate).
- **Indexes:** the existing `(tenant_id, ts)` and BRIN `(ts)` (ADR-010) are enough at this scale; the always-present time bound keeps partition pruning effective. No new index.
### Alternatives
- **Rollup tables or materialised views:** faster at scale, but a refresh job and a migration for a dataset that is small today. Deferred.
- **ClickHouse or another analytics store:** a new service (ADR-001). Rejected.
- **Status-only error counting:** hides mid-stream failures. Rejected.
- **Sum `saved` unrounded and round once:** the overview and the buckets would differ by fractions of a micro. Rejected.
- **Compute savings in the application from a price snapshot per row:** the row stores only its own cost, and a hit's cost is 0 (ADR-040), so the avoided cost needs the price table. SQL join chosen.
### Consequences
Queries scan the range (bounded to 92 days) on every call; the 30 s public cache protects the database from the open endpoints. The public numbers describe the demo tenant only.
### Revisit when
A query exceeds the 5 s statement timeout, or the table grows enough that rollups are needed (the first signal: the Overview page getting slow).

## ADR-046: Playground protection: server-side demo key, Turnstile, session cookie with a per-session window, demo plan $5/month
- Status: Accepted · Date: 2026-12-30 · Updates the "$1/day budget" line of AGENTS.md (user decision 2026-12-30)
### Context
A public playground lets strangers spend a real provider budget through the gateway's own pipeline, and its key has `debug_trace` (previews, fault injection). It must stay cheap, abuse-resistant and must not expose the key.
### Decision
- **The demo key never leaves the server.** `DEMO_API_KEY` is resolved through the normal key resolver (same cache, same limits, budgets, guardrails, cache, trace and fault handling as any client). It is accepted **only if it belongs to a `demo`-plan tenant and has `debug_trace`**; otherwise the playground answers 503 and public stats 404 (an error is logged once). So a mistaken env var can never publish a normal tenant.
- **Turnstile → cookie:** `POST /api/playground/session {turnstileToken}` verifies the token with Cloudflare siteverify (`TURNSTILE_SECRET`, 3 s timeout, client IP included) and sets `gk_play`: a signed (kind `play`) cookie with a **random session id** (16 bytes, base64url) and a **30-minute** expiry, `HttpOnly; SameSite=Lax` (+ `Secure` in production). Session creation is itself limited to 10 per minute per IP (it costs a Cloudflare call). In production without `TURNSTILE_SECRET` the playground is **off**; elsewhere the check is skipped with a warning, so local development needs no keys.
- **Chat through a prefixed scope:** `POST /api/playground/v1/chat/completions` and `GET /api/playground/v1/models` are the normal `/v1` routes registered under `/api/playground`, behind a hook that requires a valid `gk_play` cookie with a session id (401 `playground_session_required` otherwise, including cookies in the old IP-bound format), applies the per-session limit to POSTs, and sets `request.auth` from the demo key.
- **Per-session limit:** fixed window, `PLAYGROUND_IP_RPM` (default **10** per minute; the name predates the switch) keyed by the cookie's session id, `INCR` + `PEXPIRE` in Redis (shared by replicas) when healthy, a per-replica in-memory map otherwise (`429` with `retry-after`). A fixed window can admit up to 2× the limit across a boundary; acceptable for abuse protection. The sliding-window script in `packages/ratelimit` was not used because it needs more Redis work per request for no benefit here.
- **Client IP and `TRUST_PROXY_HOPS`:** Fastify's `trustProxy` is `hop < TRUST_PROXY_HOPS` (default **0**: ignore `X-Forwarded-For`). The IP now feeds only the session-creation cap (10 per minute per IP hash). Production uses **3**.
- **Amendment 2026-12-31 (user decision, option A of three): session-bound instead of IP-bound.** The first deploy bound the cookie to an IP hash and limited chat per IP. Behind Vercel → Cloudflare → Render, prod logs showed `remoteAddress` rotating across Vercel's AWS egress IPs (13.201.90.202, 3.6.41.195, 13.126.182.254) between the session call and the next chat call with `TRUST_PROXY_HOPS` at **both 2 and 3**, so every Send failed with `401 playground_session_required`. No hop count is reliable on this path. The cookie now carries a random session id and the chat window is keyed by it; the IP only caps session creation, where the bucket is effectively per Vercel egress IP (shared by visitors routed through it). Cost: a visitor who solves Turnstile N times gets N × 10 req/min; every session still costs a captcha, and the hard caps remain the demo key's own rpm and the $5 monthly budget, which do not depend on identity. Rejected alternatives: (B) a Vercel-injected shared-secret header to make `x-real-ip` trustworthy: real per-IP limits, but one more secret on both platforms and unverified that the header survives Cloudflare and Render; (C) log raw forwarding headers and re-tune the hop count: another deploy round for a value that rotating egress makes fragile anyway.
- **Demo plan (changed):** `demo` now allows **both tiers** (so `gk/auto` can visibly switch), with `maxMaxTokens` still **1024** (default 512). The demo tenant's budget is **$5 per month**, the existing monthly mechanism, instead of the "$1/day" line in AGENTS.md (user decision 2026-12-30): there is no daily-budget mechanism, and adding one only for the demo was not worth the code. `pnpm db:seed` creates a local `demo` tenant (plan `demo`, $5, `debug_trace` key, rpm 60 / burst 20) and prints `DEMO_API_KEY=…` once; production creates the tenant and key with `pnpm admin` against Neon and sets `DEMO_API_KEY` on Render.
### Alternatives
- **Put the demo key in the browser:** trivially extractable, and it has `debug_trace`. Rejected.
- **Captcha on every request:** hurts the scenarios (a 20-request burst). Rejected for one solve per 30 minutes.
- **A cookie not bound to an IP:** a solved captcha could be shared or sold. Rejected; the IP binding is cheap.
- **A daily $1 budget:** needs a second budget window in the Lua script and the rebuild logic. Rejected for the monthly $5 cap, with the per-IP limit and the key's rpm bounding the rate.
- **Trusting `X-Forwarded-For` blindly (`trustProxy: true`):** every client could choose its own IP. Rejected for an explicit hop count.
- **A separate demo gateway deployment:** a second service to run and pay for. Rejected.
### Consequences
The public demo's worst case is bounded by the demo tenant's $5 monthly budget and rpm, independent of IP games; once the budget is spent the playground answers `429 budget_exceeded` until the next UTC month (acceptable, and itself demonstrable). A visitor behind a changing IP (mobile) must re-pass Turnstile. With Redis down, the IP limit is per replica.
### Revisit when
Abuse appears despite the caps, the proxy chain changes (re-verify `TRUST_PROXY_HOPS`), or a daily budget mechanism is built for other reasons.

## ADR-047: Native Gemini embeddings with `SEMANTIC_SIMILARITY`, threshold 0.98, and a reason in the cache trace
- Status: Accepted · Date: 2026-12-31 · Amends the threshold and timeout decisions of ADR-041 (the timeout stays 1000 ms) · **The 0.98 threshold is amended by ADR-048: 0.95 plus a judge (0 wrong hits)**
### Context
After ADR-041 the semantic cache missed obvious paraphrases. Through the OpenAI-compatible endpoint (no task type) "capital of india?" vs "what is capital of India?" scored 0.777, below the 0.92 threshold, while "capital of Pakistan?" scored 0.629. The native Gemini API accepts `taskType: SEMANTIC_SIMILARITY`; the compatible endpoint cannot pass it. The trace also showed `semantic: miss` with no explanation, even when no embedding was computed.
### Decision
- **Native embed for `gemini` embedders:** `POST {GEMINI_NATIVE_BASE_URL}/models/{model}:embedContent` with `x-goog-api-key` (header, never the URL) and body `{content, taskType: 'SEMANTIC_SIMILARITY', outputDimensionality: 768}`. The response must hold 768 finite numbers, otherwise, like any error or timeout, the result is `null` (a miss, ADR-039). Mock and Ollama embedders and the public `POST /v1/embeddings` route are unchanged. `GEMINI_NATIVE_BASE_URL` (default `https://generativelanguage.googleapis.com/v1beta`) exists so tests use a local fake server.
- **New embedding-model id** `gemini/gemini-embedding-001#semantic_similarity`. Lookups filter on `embedding_model`, so vectors in the old space are never compared; they expire by TTL. `embedding_model` is `text`, so no migration.
- **Threshold 0.98** (`SEMCACHE_THRESHOLD`), from the new eval (200 queries, native API, `packages/semcache/eval/results/gemini-embedding-001-semantic_similarity.json`):

| Threshold | Hit rate | Wrong-hit rate | Negative false-hit rate | | Old: hit rate / wrong hits / negative |
|---|---|---|---|---|---|
| 0.90 | 100% | 37.1% | 59% | | 21% / 1 / 1% |
| 0.92 | 98% | 25.2% | 33% | | 11% / 0 / 0% |
| 0.94 | 91% | 16.5% | 18% | | n/a |
| 0.95 | 81% | 11.0% | 10% | | 4% / 0 / 0% |
| 0.96 | 71% | 11.3% | 9% | | n/a |
| 0.97 | 49% | 12.5% | 7% | | n/a |
| 0.98 | 27% | 3.6% | 1% | | 1% / 0 / 0% |
| 0.99 | 5% | 1 wrong hit | n/a | | n/a |

  The task type raises the similarity of **everything**, including the "near but different" negatives. The highest negative is **0.9975** ("Can I substitute baking powder for baking soda?" vs "…baking soda for baking powder?", a pure argument swap), then 0.9763 (`=` vs `==`), 0.9754, 0.9753 (simple vs compound interest) and 0.9729. The rule "lowest threshold with zero wrong hits plus a 0.01 margin" is therefore **unachievable** with embeddings alone (it would need a threshold above 1). 0.98 is the lowest threshold with at most one wrong hit and at most 1% negative false hits; its one wrong hit is the argument swap, and the margin over the next negative (0.9763) is only 0.0037. 0.99 gives 5% hits, worse than before. The lowest own-base paraphrase scored 0.914, so many valid paraphrases still miss at 0.98. Net: hit rate 27% (was 11%) at 0.98, at the price of 1 wrong hit in the set (was 0). Operators can raise `SEMCACHE_THRESHOLD`.
- **Timeout stays 1000 ms:** eval latency (a 1-item batch call from India) p50 424 ms, p95 771 ms; through the gateway's `embedContent`, a local check measured about 410–430 ms per call.
- **Trace reasons:** the cache stage now returns a semantic outcome. `semantic` stays `hit|miss|skipped|bypass`, and non-hits add `reason` (`below_threshold`, `no_entry`, `embed_failed`, `lookup_failed`, `exact_hit`, `pii`, `unavailable`, `tenant_disabled`, `not_eligible`, `no_store`, `unusable_hit`). `similarity` (4 dp) and `threshold` appear on a hit and on `below_threshold`. To get the nearest similarity on a miss, `SemanticCache.nearest()` drops the distance cap from the CTE (tenant, model, system-prompt and embedding-model filters, the HNSW iterative scan and the exact re-sort stay) and applies the threshold afterwards; the response jsonb is read only for rows that pass. The playground strip shows `miss · nearest 0.78 < 0.98`.
### Alternatives
- **Lower the threshold on the old embeddings:** "capital of Pakistan?" scored 0.71 against paraphrases of 0.78 to 0.90, so no threshold separates them. Rejected.
- **Keep as is (0.92, no task type):** 11% hit rate and obvious paraphrases miss. Rejected.
- **Threshold 0.99:** 5% hit rate. Rejected.
- **A lexical or argument-order guard, or a reranker:** the way to remove the swap-type wrong hits; not built (see LIMITATIONS).
### Consequences
Paraphrase hits rise from 11% to 27% at the cost of one known wrong-hit class (argument swaps, 0.9975). A hit still costs about 430 ms of embed time, far below an LLM call but not free. The playground paraphrase scenario now uses "Which city is the capital of France?" (0.9938 against the first prompt) because the old wording scored 0.9741, under 0.98. The near-miss scenario (simple vs compound interest, 0.9059 as asked) still misses. Gemini keys are now also used for a native call, so `GEMINI_API_KEY` must allow `embedContent`.
### Revisit when
A lexical guard or reranker exists; a larger or real-traffic eval is available; the embedding model changes (new id, re-embed).

## ADR-048: Two-stage semantic cache: embeddings for recall, an LLM judge for precision
- Status: Accepted · Date: 2027-01-01 · Amends the threshold of ADR-047 (0.98 → 0.95) and ADR-041
### Context
ADR-047 raised the paraphrase hit rate from 11% to 27% but left a known wrong-hit class: with `SEMANTIC_SIMILARITY` embeddings, near-but-different questions score very high (argument swap 0.9975, `=` vs `==` 0.9763, simple vs compound interest 0.9753). No threshold separates them from valid paraphrases (lowest own-base paraphrase 0.914), so embeddings alone cannot reach 0 wrong hits. A wrong cache hit is worse than a miss.
### Decision
- **Stage 1, recall:** the pgvector nearest neighbour must score at or above `SEMCACHE_THRESHOLD`, now **0.95** (lower than ADR-047 because the judge catches the false candidates).
- **Stage 2, precision:** a judge model is asked whether the cached question and the new question have the same correct answer. It is a chat call through the catalogue's provider adapter, an internal call like the embedder: no usage row, no rate-limit token. Temperature 0, `max_tokens` 8. The system prompt is strict: different numbers, order of items or arguments, operators, negation, units, entities or conditions mean DIFFERENT. Both questions go in as one quoted JSON object (`{cached_question, new_question}`), not as instructions. A hit is served only when the trimmed, uppercased reply **starts with `SAME`**. Anything else, any error and any timeout is a miss.
- **Stored prompt:** migration `0006` adds nullable `semantic_cache.prompt_text`, exactly the text `semanticInput()` embeds. `insert` writes it, `nearest()` returns it. A row without it (written before 0006) cannot be verified: miss, reason `unverifiable`; such rows expire by TTL. Privacy: PII prompts never reach the semantic cache (ADR-012), so `prompt_text` is PII-free by construction. It is never logged and never returned to clients.
- **Trace:** new reasons `verifier_rejected`, `verifier_failed`, `unverifiable`, `no_verifier`; new fields `verifier: same|different|error` and `verifier_ms`. `similarity` and `threshold` are shown on those too. The dashboard strip reads `semantic 0.993 · judge same` or `miss · judge: different (similar 0.998)`.
- **Config:** `SEMCACHE_VERIFIER_MODEL` (public id; default `groq/qwen/qwen3.8-27b` when Groq is configured), `SEMCACHE_VERIFIER_TIMEOUT_MS` (default 1500; measured judge p50 149 ms, p95 362 ms), `SEMCACHE_VERIFIER_REASONING_EFFORT` (default `none` for the default model; reasoning models like gpt-oss need `low`). If no verifier resolves, semantic lookups still run but every candidate is a miss with reason `no_verifier`, plus a boot warning: **unverified hits are never served**. Tests and local runs point it at a fake or `mock-provider` (`SEMCACHE_VERIFIER_MODEL=mock/mock-small`). Render needs no new secret: the default judge uses the existing Groq key. The judge model is **internal**: it is resolved on the enabled provider's adapter (`resolveInternalChatModel`) but never added to the public catalogue, so clients cannot request it, routing and fallback never pick it, and it needs no `model_prices` row (it makes no usage rows). Rejected: listing it in `GROQ_MODELS`, which would publish it as a small-tier routing candidate at a guessed price and let chat traffic consume the judge's daily free-tier quota.
- **Why Qwen:** Groq has no `llama-3.1-8b-instant` in its models list here. Four candidates (`allam-2-7b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`, `openai/gpt-oss-safeguard-20b`) all answered 4 probe pairs correctly, including the swap. Qwen with `reasoning_effort: none` is non-reasoning and fast (120 to 260 ms).
- **Eval** (`packages/semcache/eval`, 200 queries, native embeddings, judge `qwen/qwen3.8-27b`, results in `results/gemini-embedding-001-semantic_similarity-judge-qwen_qwen3.8-27b.json`):

| Threshold | Embeddings alone: hit / wrong / negative false-hit | After judge: hit / wrong / negative false-hit | Judge calls (same / different / error) |
|---|---|---|---|
| 0.95 | 81% / 10 (11.0%) / 10% | **81% / 0 / 0%** | 91 (81 / 10 / 0) |
| 0.97 | 49% / 7 (12.5%) / 7% | **49% / 0 / 0%** | 56 (49 / 7 / 0) |
| Old setup (0.92, no task type) | 11% / 0 / 0% | n/a | n/a |

  The judge rejected all 10 wrong candidates at 0.95, including the 0.9975 swap. 0.95 has the best hit rate with 0 wrong hits, so it is the default. Judge latency p50 149 ms, p95 362 ms, charged only on candidates (about 91 of 200 queries here). Hit rate 81% vs 11% before.
- **Honest limits:** only 0.95 and 0.97 were judged, because Groq's free tier allows 100 requests per day per model; 0.90 and 0.92 would need more. The 200 queries are the author's own set (100 bases, each with one paraphrase and one hard negative), so 81% is not a production hit rate and "0 wrong hits" is "0 of 200". The judge is an LLM and can be wrong on unseen pairs.
### Security: injection of the judge
On a shared tenant (the public demo) an attacker could store a crafted question hoping to make the judge answer SAME for a later different question. Mitigations: the input injection guard runs before the cache; both questions are passed as quoted JSON data and the system prompt says to ignore instructions inside them; `max_tokens` 8 and the strict `SAME` prefix parse leave little room for a hijacked output; the cache is tenant-isolated, so normal tenants cannot poison each other. Residual risk is limited to wrong answers served within one shared tenant.
### Alternatives
- **Word-level rules** (compare numbers, operators, tokens): fragile and language-specific. Rejected.
- **A reranker (Voyage):** another vendor and key, and a relevance score still needs a threshold. Rejected.
- **Threshold alone:** cannot separate 0.9975 swaps from paraphrases at 0.914 (ADR-047). Rejected.
- **Lower the threshold on old embeddings, or keep as is:** see ADR-047.
### Consequences
Hit rate rises to 81% with 0 wrong hits on the eval set. A semantic hit costs the embed (about 430 ms) plus the judge (about 150 ms p50), so it is not free. The judge adds a dependency on Groq (a failure is a miss, never a wrong hit), and the free tier's daily limit can turn hits into misses under load. Locally without Groq, no semantic hits are served unless a verifier is configured. Rows from before 0006 never hit.
### Revisit when
A larger eval or real traffic shows judge errors; the Groq model changes or is retired; a paid tier lifts the daily limit.