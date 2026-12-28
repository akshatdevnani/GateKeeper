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
- Status: Accepted · Date: 2026-11-29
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
- Status: Accepted · Date: 2026-11-29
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
Gemini `gemini-embedding-001` with `output_dimensionality = 768` in both environments (verify model name and parameter against docs at implementation). `embedding_model` stored per row. Tests use a deterministic fake embedder. 80 ms timeout → skip semantic lookup.
### Alternatives
- **Ollama `nomic-embed-text` in dev, a different model in prod:** $0 dev; measurements don't transfer.
- **Local ONNX model in-process (MiniLM, 384-d):** no network; CPU on the event loop and RAM pressure on free tiers.
### Consequences
Dev semantic-cache work needs a free Gemini key; external dependency on the hot path (bounded by timeout).
### Revisit when
Free-tier limits or latency become a problem → local ONNX in a worker thread.

## ADR-012: Caching defaults and PII rules
- Status: Accepted · Date: 2026-11-29
### Context
Caching saves money but risks wrong or leaked answers.
### Decision
Exact and semantic caches **on by default**, switchable per tenant (`cache_exact`, `cache_semantic`). Eligibility: temperature ≤ 0.2, no tools, no `no-store` header; semantic only for single-turn requests, threshold 0.95. When PII is detected: the exact key is built from the **raw** normalised request, the **masked** response is stored, and the semantic cache is skipped.
### Alternatives
- **Semantic opt-in:** safer for personalised apps; fewer demo hits.
- **Masked-prompt keys:** more hits; two prompts differing only in PII value would share an answer.
- **No caching when PII present:** simplest; loses savings.
### Consequences
The README must report the wrong-hit rate because semantic caching is on by default.
### Revisit when
A tenant reports a wrong semantic hit → raise threshold or make semantic opt-in.

## ADR-013: Resilience — retries, per-replica breaker, fallback before first byte
- Status: Accepted · Date: 2026-11-29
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
- Status: Accepted · Date: 2026-11-29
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
- Status: Accepted · Date: 2026-11-29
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
- Status: Accepted · Date: 2026-12-01 · Supersedes the region part of ADR-017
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
