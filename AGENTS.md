# Gatekeeper: LLM gateway and AI cost-control plane

Brief for AI coding agents. GitHub Copilot CLI loads this file automatically when it starts in this folder.
Visual spec (animated architecture + request flowchart): `E:\Proj\sde-project-roadmap\projects\01-gatekeeper.html`; its data is in `E:\Proj\sde-project-roadmap\assets\data\01-gatekeeper.js`.
If this file and the code disagree, the code wins. Update this file in the same change.
How to work with me (process, git and reporting rules): `CLAUDE.md`. Detailed design: `docs/` (architecture, database, API, and ADRs in `docs/DESIGN_DECISIONS.md`).

## About me and how to help
- This is project 1 of my portfolio roadmap. I have about 25 h/week next to a job, and the target is **4 weeks**.
- I'm comfortable with JS/Node, React, SQL, MongoDB, Java and C++. My goal is to learn production backend and AI-infrastructure skills, and to finish with a **deployed, measured** project for my resume.
- Work in small, reviewable steps. Each step should run and come with tests.
- Before building a core piece (SSE proxy, rate limiter, circuit breaker, semantic cache, PII scrubber), explain the design and its main trade-off in a few lines, then implement it.
- When a task in the **Plan** checklist is done and verified, tick it. If commands, layout or schema change, update the matching section here.
- Don't add services or infrastructure that aren't listed here (no Kubernetes, microservices, Kafka or ORMs) without asking first.

## What it is
A drop-in, **OpenAI-compatible** proxy. Apps call it instead of calling OpenAI, Anthropic, Gemini or others directly. It:
- authenticates virtual API keys;
- enforces per-key rate limits and per-tenant monthly $ budgets;
- masks PII and scores prompt injection;
- caches answers (exact and semantic);
- routes each request to the cheapest capable model and fails over when a provider is down;
- records tokens, cost and latency for every call, shown on a React dashboard.

Later projects (Wayfinder at `E:\Proj\Wayfinder`, DiffSense, AskDB…) will only change their OpenAI SDK `baseURL` to point here, so **OpenAI API compatibility is a hard requirement**. Test it with the official `openai` npm SDK. Wayfinder calls Voyage AI directly for embeddings and reranking; a Voyage adapter here is optional.

## Request pipeline (order matters)
1. **Auth:** read `Authorization: Bearer gk_…`, look up its SHA-256 hash, and resolve the tenant and plan. Return `401` on failure.
2. **Limits:** a Redis Lua token bucket per key, plus a monthly $ budget per tenant. Return `429` with `Retry-After` and `x-ratelimit-*` headers when exceeded.
3. **Input guardrails:** mask PII and secrets with reversible placeholders, then score the prompt for injection. Return `400` (policy block) above the threshold.
4. **Cache:** exact cache first (Redis), then semantic cache (pgvector). On a hit, return the cached answer at $0, replayed as SSE when `stream: true`.
5. **Route:** a policy picks the provider and model by cost, latency, capability and tenant tier. Aliases like `gk/cheap`, `gk/fast`, `gk/smart` and `gk/auto` (heuristic prompt-complexity score picks the tier, ADR-042) resolve through the policy.
6. **Call the provider** with a timeout. On timeout, connection error, `429` or `5xx`: retry with exponential backoff and full jitter, use a circuit breaker per provider, then try the fallback chain. If every provider fails, return `502`/`503`.
7. **Output guardrails:** restore PII placeholders and re-check for leaked PII. Validate `response_format` JSON schemas on non-stream responses.
8. **Log asynchronously** when the stream ends or the client aborts: tokens, cost, TTFT, latency, gateway overhead, cache status, provider and fallback flag. Also emit an OpenTelemetry GenAI span.

Errors use the OpenAI shape: `{ "error": { "message", "type", "code" } }`.
Response headers: `x-request-id`, `x-gatekeeper-cache: hit|semantic|miss|bypass`, `x-gatekeeper-provider`, `server-timing` (gateway time vs upstream time; implemented in Week 4, streams measure up to the first byte, ADR-043).
Keys with `debug_trace` enabled (demo and admin keys only, never normal tenants) also get `x-gatekeeper-trace`. It's a compact JSON list of pipeline stages, each with its decision and time in ms, and it drives the public playground.
Endpoints: `POST /v1/chat/completions` (stream and non-stream), `POST /v1/embeddings` (later RAG projects need it), `GET /v1/models`, `GET /healthz`, and `/admin/*` (tenants, keys, usage) behind an admin token.

## Design rules (correctness first)
- **Streaming:** forward chunks as they arrive and end with `data: [DONE]`. If the client disconnects, abort the upstream call (AbortController) and still log partial usage. **Fallback is only allowed before the first byte reaches the client.** After that, send an error event and close.
- **Retries:** never retry `400`/`401`/`403`. Honour the provider's `Retry-After`. Use at most 2 retries, all inside one overall deadline.
- **Circuit breaker:** one per provider (optionally per model). It moves closed → open after N failures within a window, then half-open with a single probe after a cooldown.
- **Token usage:** use the usage numbers the provider reports. For OpenAI-compatible streams, send `stream_options: { include_usage: true }` upstream where supported. Anthropic reports usage in `message_start` and `message_delta`. Estimate tokens only for budget reservations.
- **Money:**
  - Store money as integer **micro-dollars** (BIGINT), never floats.
  - Prices live in a `model_prices` table with `effective_from`.
  - A budget check must **reserve** the estimated maximum cost (prompt estimate + `max_tokens` × price) atomically in the same Lua script as the limit check, then **reconcile** with the actual cost afterwards.
- **Rate limiter:** one Lua script does refill, check and decrement atomically, using Redis server time (`TIME`) rather than each replica's clock. Set TTLs on keys. It must stay correct with 3 gateway replicas.
- **Redis vs Postgres:** Redis holds live counters. Postgres `usage` is the source of truth; if a Redis counter is missing, rebuild it from Postgres.
- **Redis down (hybrid, ADR-009):** each replica falls back to an in-memory bucket at `rpm / expected_replicas` and a budget check against last-known spend plus local in-flight. Skip caches, warn and emit a metric, and replay reconcile deltas when Redis returns.
- **Default `max_tokens` (ADR-019):** if a request omits it, reserve for **and** send upstream the plan's `default_max_tokens`.
- **Cache safety:**
  - Cache keys include the tenant, the resolved model, the normalised messages, tools, `response_format` and sampling params. **Never share cache entries across tenants.**
  - Exact and semantic caches are on by default and can be switched off per tenant (`cache_exact`, `cache_semantic`).
  - Cache only when temperature ≤ 0.2 (configurable) and no tools are used.
  - If PII is detected: build the exact-cache key from the raw normalised request, store the masked response, and skip the semantic cache (ADR-012).
  - The `x-gatekeeper-cache: no-store` request header bypasses the cache.
  - Use the semantic cache only for single-turn requests (system prompt + one user message), filtered by tenant, model and system-prompt hash.
  - Two-stage (ADR-048): similarity candidates at 0.95 cosine (native `SEMANTIC_SIMILARITY` embeddings, ADR-047) are confirmed by an LLM judge (`SEMCACHE_VERIFIER_MODEL`, default Groq `qwen/qwen3.8-27b`); the stored `prompt_text` is compared to the new question and only a reply starting with `SAME` serves a hit, any error is a miss, and no judge means no semantic hits. Always measure the **wrong-hit rate** as well as the hit rate.
  - Pick one embedding model and keep its dimension fixed. Changing it means a new column and re-embedding.
- **PII:**
  - Detect cards (Luhn), Aadhaar (Verhoeff), PAN (`AAAAA9999A`), emails, phone numbers and API-key/secret patterns.
  - Placeholders like `<EMAIL_1>` are stored per request and restored in the output.
  - For streams, use a small rolling buffer so placeholders split across chunks are still restored without hurting TTFT.
- **Secrets and privacy:**
  - Provider keys live only in env vars.
  - Tenant keys are `gk_` + 32 random bytes. Store only the SHA-256 hash and an 8-character prefix, and show the full key once.
  - Never log raw prompts, completions or keys by default. Prompt logging is opt-in per tenant and always PII-masked.
- **Gateway overhead** is the headline metric: total time minus upstream time. Measure it against `mock-provider` with a fixed latency.

## Stack
| Layer | Choice | Notes |
|---|---|---|
| Runtime | Node.js current LTS + TypeScript (strict, ESM) | pnpm workspaces |
| HTTP | Fastify | pino JSON logs (built in), request ids |
| Validation | zod | HTTP bodies, env config and provider responses |
| Redis | ioredis | Local Redis via Docker; Upstash (`rediss://`) in prod |
| Postgres | `pg` + plain SQL migrations | Local `pgvector/pgvector` image; Neon in prod |
| Embeddings | Gemini `gemini-embedding-001` at 768 dims in **both** dev and prod (ADR-011); the semantic cache calls the native `embedContent` with `taskType: SEMANTIC_SIMILARITY` (ADR-047, model id `…#semantic_similarity`) | Candidates above 0.95 are confirmed by a Groq judge (ADR-048, no new secret); same vector space so hit-rate measurements transfer; tests use a fake embedder; 1000 ms embed timeout → skip (ADR-041; was 80 ms) |
| Dashboard auth | Hand-rolled GitHub OAuth on the gateway, allowlisted logins, HMAC-signed httpOnly session cookie, CSRF via SameSite=Lax + JSON + Origin (ADR-016, ADR-044); `ADMIN_DEV_LOGIN` for local dev only | Vercel rewrites `/api/*` to the gateway so cookies are first-party |
| Providers | OpenAI-compatible adapter + native Anthropic adapter | Ollama and `mock-provider` keep development at $0 |
| Dashboard | React + Vite + Recharts | Vercel |
| Observability | OpenTelemetry JS with GenAI semantic conventions | e.g. `gen_ai.request.model`, `gen_ai.usage.input_tokens` |
| Tests / load | Vitest; k6 | No test may call a real paid API |
| Deploy | Docker → Render or Koyeb; GitHub Actions CI | Render free sleeps when idle, so measure on a warm instance |

### Providers
- **OpenAI-compatible adapter:** covers OpenAI, Groq (`https://api.groq.com/openai/v1`), Gemini (`https://generativelanguage.googleapis.com/v1beta/openai/`) and Ollama (`http://localhost:11434/v1`). Handle their differences in usage reporting, error codes and unsupported params. Verify base URLs in each provider's docs.
- **Anthropic adapter:** use the native Messages API (top-level `system`, content blocks, `tool_use`, typed SSE events) and translate it to and from the OpenAI format. Build this translation yourself; it's a core learning goal.
- Set a hard spending cap in every paid provider's dashboard before using its key.
- **Available keys (ADR-018):** Groq, Gemini (free) and local Ollama only. There's no Anthropic key, so the Anthropic adapter is built and tested against recorded or hand-written fixtures only.
- **Hosting (ADR-017, region superseded by ADR-028):** Render (virginia, `render.yaml` Blueprint) + Neon direct connection (AWS us-east-1) + Upstash in us-east-1, plus Vercel. Token admin API off in prod (`/api/admin/*` works for allowlisted dashboard sessions only, ADR-044); Groq only. One prod replica; the 3-replica proof runs locally. Never point k6 at prod Upstash.

## Repo layout (planned)
```
apps/gateway/          Fastify server: routes, pipeline, admin API
apps/dashboard/        React + Vite + Recharts: admin pages, public demo view and the /playground page (built locally; README inside)
apps/mock-provider/    Fake OpenAI-compatible server: configurable latency, errors, timeouts, slow streams
packages/sse-proxy/    Side project 1: streaming proxy with abort + backpressure
packages/ratelimit/    Side project 2: token bucket + sliding window in Redis Lua
packages/providers/    Side project 3: adapters, retries, circuit breaker
packages/semcache/     Side project 4: exact + semantic cache
packages/semcache/eval/ Paraphrase set (paraphrases.json), eval runner and results (eval/results/)
packages/pii-scrub/    Side project 5: detectors + reversible placeholders
db/migrations/         Numbered .sql files
load/                  k6 scripts
docker-compose.yml     Whole local stack (gateway, mock-provider, seed, Postgres/pgvector, Redis); host ports via GK_*_PORT
Dockerfile             Multi-stage, targets gateway and mock-provider (TS runs natively, no build); .dockerignore
scripts/                compose-smoke.sh
.env.example           Every env var, documented
tests/                 System-wide tests needing the whole stack: SDK compat, 3-replica limits, chaos
docs/                  REQUIREMENTS, ARCHITECTURE, DATABASE_DESIGN, API_DOCUMENTATION, DESIGN_DECISIONS (ADRs),
                       IMPLEMENTATION_LOG, TESTING, TRADEOFFS, LIMITATIONS, INTERVIEW_PREP
docs/media/            README GIF, architecture diagram, benchmark charts
CLAUDE.md              Engineering guidelines for AI assistants (process, git, completion reports)
```
There is no root `src/`; code lives in `apps/*` and `packages/*`.
Packages must not import from `apps/`. Each package has its own README and tests, and could be published to npm on its own.

## Data model (initial; full detail in `docs/DATABASE_DESIGN.md`)
- `tenants`(id, name, plan, monthly_budget_micros, prompt_logging bool, cache_exact bool, cache_semantic bool, created_at, disabled_at)
- `api_keys`(id, tenant_id, key_hash UNIQUE, prefix, name, rpm, burst, debug_trace bool, revoked_at, last_used_at, created_at)
- `usage`(id, ts, request_id, tenant_id, key_id, provider, model, route, input_tokens, output_tokens, cached_input_tokens, usage_estimated bool, cost_micros, ttft_ms, latency_ms, overhead_ms, status, cache, fallback bool, attempts, client_aborted bool, error_code). Range-partitioned by month on `ts`; PK `(id, ts)`, `UNIQUE(request_id, ts)` with `ts` fixed at request start; advisory-locked `ensure_partitions()` at boot and daily (ADR-010).
- `model_prices`(provider, model, input_micros_per_mtok, output_micros_per_mtok, cached_input_micros_per_mtok, effective_from)
- `semantic_cache`(id, tenant_id, model, context_hash, embedding_model, embedding vector(768), response jsonb, hits, created_at, expires_at). `context_hash` covers the system prompt, sampling params and `response_format`; `prompt_text` (nullable, migration 0006) holds exactly the embedded text, PII-free by construction, so a judge can verify candidates (ADR-048). HNSW index with `vector_cosine_ops` plus a tenant/model/context/embedding-model filter index.

## Commands
Run from the repo root. Requires Node 26 LTS (`.nvmrc`) and pnpm 12.23.0 (`packageManager`).
```
pnpm install                 # install workspace dependencies
docker compose up --build    # whole stack, zero keys: gateway on 127.0.0.1:8080 + mock-provider + Postgres + Redis; one-shot `seed` prints a NEW key (`docker compose logs seed`)
docker compose up -d --wait postgres redis  # databases only, for dev/tests: Postgres 18 + pgvector on localhost:15432, Redis 8 on localhost:16379
docker compose down          # stop (data kept in the pgdata volume)
bash scripts/compose-smoke.sh  # build + up + seed key + /readyz, /v1/models, chat; then down -v (CI job `docker`; env GK_SMOKE_PROJECT, GK_SMOKE_ENV_FILE)
pnpm format:check            # Prettier (markdown docs are excluded on purpose)
pnpm format                  # apply Prettier
pnpm lint                    # ESLint, type-aware
pnpm typecheck               # tsc --noEmit for root config + every workspace package
pnpm test                    # Vitest, all workspaces (integration tests need `docker compose up -d postgres redis`; each file uses a throwaway gk_test_* database)
pnpm test:compat             # black-box: official openai SDK vs real gateway + mock-provider processes (needs docker Postgres)
pnpm test:system             # multi-process: 3 gateways share one rate limit/budget; fallback + chaos (needs docker Postgres + Redis; uses Redis DB 15)
pnpm test:compat:live        # opt-in: 2 tiny requests to Groq free tier via the gateway (loads .env; sets GK_LIVE=1)
pnpm eval:semcache           # paraphrase eval: hit and wrong-hit rate at 0.90/0.95/0.98; `--judge-model` adds the LLM judge (loads .env, needs GEMINI_API_KEY; `--embedder fake` for an offline smoke run)
pnpm db:migrate              # apply db/migrations/*.sql (also runs at gateway boot unless MIGRATE_ON_BOOT=false)
pnpm db:seed                 # local-dev tenant + a NEW internal key printed once (refuses NODE_ENV=production)
pnpm admin tenant:list       # admin CLI straight to Postgres: tenant:create|list|disable|enable, key:create|list|revoke (--help)
pnpm admin price:set|price:list  # model_prices: new dated row per change; the gateway refuses to boot when a catalogue model has no price
pnpm --filter @gatekeeper/gateway dev       # gateway on 127.0.0.1:8080 (watch mode); env in apps/gateway/README.md
pnpm --filter @gatekeeper/gateway start     # same, without watch (TypeScript runs natively on Node 26, no build step)
pnpm --filter @gatekeeper/mock-provider dev     # mock provider on 127.0.0.1:4010 (watch mode); knobs in apps/mock-provider/README.md
pnpm --filter @gatekeeper/mock-provider start   # same, without watch
pnpm --filter @gatekeeper/dashboard dev     # dashboard + playground on http://localhost:5173; /api proxied to GATEWAY_URL (default http://127.0.0.1:8080)
pnpm --filter @gatekeeper/dashboard build   # production bundle (also: test, preview); VITE_TURNSTILE_SITE_KEY at build time
```
Not yet available: k6. Add it here when it exists.
Host ports 15432/16379 avoid Windows Hyper-V excluded port ranges (`netsh interface ipv4 show excludedportrange protocol=tcp`).

TypeScript rules that follow from native type stripping (ADR-020): no `enum`, `namespace` or constructor parameter properties; relative imports end in `.ts`; use `import type` for type-only imports.

## Plan: 4 weeks, ship something live every Sunday (tick when done and verified)
**Week 1: streaming MVP**
- [x] Scaffold the pnpm monorepo, TypeScript strict config, ESLint/Prettier, Vitest, docker-compose and GitHub Actions CI (lint, typecheck, test)
- [x] `mock-provider`: OpenAI-compatible responses, configurable latency, errors and timeouts, slow streams
- [x] `POST /v1/chat/completions` (stream and non-stream) through to Ollama/Groq; `GET /v1/models`; client abort cancels upstream (verified live on Groq; Ollama untested)
- [x] Tenants and hashed API keys, an admin endpoint/CLI to create keys, `401` handling
- [x] Usage rows with tokens, cost, TTFT, latency and overhead
- [x] Integration test: the official `openai` SDK works by changing only `baseURL`
- [x] `docker compose up` runs the gateway, mock-provider and databases with **zero API keys**, so reviewers can try it locally
- [x] Ship #1: gateway on Render + Neon; README quick-start; short post (see Showcase) (live at https://gatekeeper-gateway-tdte.onrender.com; post still to do)

**Week 2: reliability and limits**
- [x] `packages/providers`: OpenAI-compatible and Anthropic adapters, including streaming and tool-call translation (Anthropic verified against fixtures only, ADR-018)
- [x] Timeouts, retries (backoff + full jitter, `Retry-After`), circuit breaker per provider, fallback chain (before first byte only)
- [x] Routing policies and `gk/*` aliases; `POST /v1/embeddings`
- [x] `packages/ratelimit`: token bucket + sliding window in Lua; monthly $ budgets with reserve and reconcile; `429` + headers (sliding window built and tested; wired for the per-IP demo limit in Week 4)
- [x] Tests: 3 gateway instances share one limit without over-admitting; a mock-provider outage triggers fallback
- [ ] Ship #2 (Upstash in prod) + short post

**Week 3: cache and guardrails**
- [x] Exact cache (Redis, TTL) and semantic cache (pgvector HNSW), with cache hits replayed as SSE
- [x] 200-question paraphrase set; report hit rate and wrong-hit rate at thresholds 0.90, 0.95 and 0.98 (100 bases, each with a paraphrase and a negative = 200 queries, Gemini 768 dims, 2026-12-29: hit rate 21% / 11% / 4% / 1% at 0.90 / 0.92 / 0.95 / 0.98; one wrong hit at 0.90 (simple vs compound interest), 0 at 0.92 and above; default threshold now 0.92, embed timeout 1000 ms, ADR-041). Re-run 2026-12-31 with the native API and `taskType: SEMANTIC_SIMILARITY`: hit rate 100% / 98% / 81% / 27% at 0.90 / 0.92 / 0.95 / 0.98 but wrong hits 59 / 33 / 10 / 1 (negatives score up to 0.9975); default threshold was then 0.98 (27% hit, 1 wrong hit), ADR-047. Re-run 2026-01-01 with an LLM judge on candidates: 81% hit, 0 wrong hits, 0% negative false-hit at 0.95; default threshold now 0.95 + judge, ADR-048)
- [x] `packages/pii-scrub`: detectors, reversible placeholders, streaming-safe restore
- [x] Injection scoring (heuristics; the LLM classifier is deferred), `400` policy block, attack test cases (OWASP LLM01): 42/47 detected, 1/47 false positive
- [x] `response_format` JSON-schema validation for non-stream responses
- [ ] Ship #3 + short post

**Week 4: prove it and productise**
_Built locally 2026-12-30, deploy pending (not ticked until live): dashboard, public demo view, playground, `gk/auto`, trace/fault headers, `server-timing`, demo protection. See ADR-042 to ADR-046._
- [ ] Dashboard: spend per tenant per day, p50/p95 latency per model, cache hit rate, $ saved, error rate per provider, fallback count. Include a public read-only view of the demo tenant.
- [ ] OpenTelemetry GenAI spans
- [ ] k6: gateway overhead p50/p95 against fixed-latency mock-provider; sustained RPS across 3 replicas
- [ ] Chaos run: kill a provider mid-test and report the availability gained from fallbacks
- [ ] `/playground` (see Showcase): pipeline stages animated from `x-gatekeeper-trace`, plus one-click scenarios
- [ ] Demo protection: demo key with a $5/month budget (decision 2026-12-30, supersedes $1/day), both tiers, `max_tokens` ≤ 1024, a per-session limit and Cloudflare Turnstile (ADR-046)
- [ ] README as described in Showcase, ADRs kept current in `docs/DESIGN_DECISIONS.md`, charts in `docs/media/`
- [ ] 2–3 minute demo video and README GIF
- [ ] Ship #4, a deep technical post, and the repo pinned first on my GitHub profile

**Cut line if behind** (cut in this order): OTel spans → Anthropic adapter (fixture-only, no key) → LLM injection classifier → playground animation (keep a plain trace table) → paraphrase set down to 100 questions.
**Never cut:** streaming, keys, limits + budgets, fallback, usage logging, deployment, the README first screen with real metrics, and the demo video.

## Metrics for the README and resume
- Gateway overhead p50/p95, excluding provider time (target < 15 ms)
- Semantic cache hit rate **and** wrong-hit rate
- $ saved compared with calling providers directly (cache + routing)
- Availability gained by fallbacks during simulated outages
- Sustained RPS under k6 across 3 replicas

## Showcase: make an invisible backend visible
A reviewer spends about 2 minutes: pinned repo → README first screen → live demo → one random code file. A gateway has no UI of its own, so the showcase has to make the pipeline visible.

**`/playground` (public, uses the demo key):** type a prompt and watch each stage light up (auth → limits → guardrails → cache → route → provider → log), with cache status, provider, cost and gateway overhead for that request. One-click scenarios:
- Ask a question, then a paraphrase → semantic cache hit (latency and $ side by side)
- Burst 20 requests → `429` + `Retry-After`
- A prompt containing an email or card number → masked before it reaches the provider
- A prompt-injection attempt → `400` policy block
- "Provider outage" → fallback; the user still gets an answer. Use a fault-injection header honoured **only** for `debug_trace` keys.

**README first screen, in this order:**
1. One-line pitch
2. CI and live-demo badges
3. Playground GIF
4. "Try it": playground link + a 3-line OpenAI SDK snippet that only changes `baseURL` and the key
5. Results table with real numbers, each linked to how it was measured
6. Mermaid architecture diagram (GitHub renders it)

**Below the fold:**
- Request pipeline
- Design decisions and trade-offs (link the ADRs)
- Benchmarks: charts, the exact k6 command, and the hardware used
- Failure analysis: real semantic-cache wrong hits, and what broke in the chaos run
- Limitations and next steps
- Local run with `docker compose up` (no keys needed)
- "This demo is protected by Gatekeeper's own budgets."

**Honesty rule:** report weak numbers too (wrong-hit rate, cold starts on the free tier). Measured, honest numbers are what make the project credible.

**Demo video script (2–3 min):**
- 0:00 The problem: apps calling LLMs directly have no limits, no cost visibility and no outage handling
- 0:20 The drop-in: change `baseURL`
- 0:40 Cache miss vs semantic hit
- 1:10 Kill a provider → fallback
- 1:30 Burst → `429`; PII masked; injection blocked
- 2:00 Dashboard: $ saved, p95 latency
- 2:30 Numbers + links

**Build in public:**
- After every Ship: a short LinkedIn post with what shipped, one number, one lesson and a GIF.
- After Week 4: one deep technical post (dev.to, Hashnode or Medium). Ideas: “A rate limiter that holds across 3 replicas” or “Semantic caching: the wrong-hit rate nobody reports”. Link the posts from the README.

**Extra proof:**
- Publish `packages/ratelimit` and `packages/pii-scrub` to npm under a scoped name.
- Route the next projects (Wayfinder, …) through Gatekeeper and list them under "Used by" in the README.
- Pin the repo first on GitHub and mention it in the profile README.
- Add the live demo and the video to LinkedIn Featured.
- Fill in the resume bullets from the roadmap spec with real numbers.

**Interview walkthrough (5 min):** the diagram, one request end to end, 3 trade-offs, 1 failure and how it was fixed, and the numbers.

## Conventions
- TypeScript `strict`; no `any` in exported APIs; ESM only.
- Validate every boundary with zod. Load config from env and validate it at startup. Keep `.env.example` current. Never commit secrets.
- Time in ms, timestamps in UTC, money in micro-dollars.
- Unit tests for pure logic. Integration tests against docker-compose Redis/Postgres plus `mock-provider`.
- Conventional Commits (`feat:`, `fix:`, `test:` …).

## References (checked Nov 2026)
- OpenAI Chat API reference: https://developers.openai.com/api/reference/resources/chat
- Anthropic Messages API: https://platform.claude.com/docs/en/api/messages
- Gemini OpenAI compatibility: https://ai.google.dev/gemini-api/docs/openai
- Groq OpenAI compatibility: https://console.groq.com/docs/openai
- Ollama OpenAI compatibility: https://docs.ollama.com/api/openai-compatibility
- Server-sent events (MDN): https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
- Fastify docs: https://fastify.dev/docs/latest/
- Redis Lua scripting: https://redis.io/docs/latest/develop/programmability/eval-intro/
- Stripe on rate limiters: https://stripe.com/blog/rate-limiters
- Timeouts, retries and backoff with jitter (AWS): https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
- Circuit breaker (Martin Fowler): https://martinfowler.com/bliki/CircuitBreaker.html
- pgvector: https://github.com/pgvector/pgvector · Neon pgvector: https://neon.com/docs/extensions/pgvector
- OpenTelemetry GenAI semantic conventions: https://opentelemetry.io/docs/specs/semconv/gen-ai/
- OWASP Top 10 for LLM Applications 2026: https://genai.owasp.org/top-10-for-llm-applications-2026/
- k6 docs: https://grafana.com/docs/k6/latest/
- Existing gateways to study (read them, don't copy): https://github.com/BerriAI/litellm · https://github.com/Portkey-AI/gateway
