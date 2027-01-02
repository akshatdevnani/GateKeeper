# Implementation log

One entry per completed task, newest first.

**Template**
```
## YYYY-MM-DD — Title
- What: …
- Why: …
- Files: …
- Tests: command → actual result
- Notes / follow-ups: …
```

## 2027-01-01 — Two-stage semantic cache: LLM judge confirms embedding candidates (ADR-048)
- What: migration `0006` adds `semantic_cache.prompt_text` (the embedded text). `SemanticCache.insert/nearest` store and return it. New `cache/verifier.ts` asks a chat model (default `groq/qwen/qwen3.8-27b`, internal: resolved on the Groq adapter but not published in `/v1/models` or used for routing, `reasoning_effort: none`, temperature 0, `max_tokens` 8) whether the cached and new questions have the same answer; the stage serves a candidate (similarity ≥ `SEMCACHE_THRESHOLD`, now 0.95) only on a reply starting with `SAME`. New trace reasons `verifier_rejected`, `verifier_failed`, `unverifiable`, `no_verifier` and fields `verifier`, `verifier_ms`; the dashboard strip shows the verdict. New env `SEMCACHE_VERIFIER_MODEL`, `SEMCACHE_VERIFIER_TIMEOUT_MS` (1500), `SEMCACHE_VERIFIER_REASONING_EFFORT`. The eval got `--judge-model`, `--judge-base-url`, `--judge-interval-ms`, `--judge-max-tokens`, `--judge-reasoning-effort`, `--vectors-cache`.
- Why: embeddings alone cannot reach 0 wrong hits (ADR-047: 10 wrong hits at 0.95, a 0.9975 argument swap). A judge on candidates only buys precision for ~150 ms.
- Files: `db/migrations/0006_*.sql`, `packages/semcache/src/semantic.ts`, `packages/semcache/eval/run.ts` (+ tests, results JSON), `apps/gateway/src/{config.ts,trace.ts,routes/chat.ts}`, `apps/gateway/src/cache/{verifier.ts,stage.ts,setup.ts}` (+ tests), `apps/dashboard/src/api/trace.ts` (+ test), docs, `.env.example`, `.gitignore`.
- Tests: `pnpm format:check`, `pnpm lint`, `pnpm typecheck` clean; `pnpm test` 61 files, 799/799 passed. Eval (200 queries, native embeddings, judge qwen3.8-27b): at 0.95 81% hit / 0 wrong / 0% negative false-hit (embeddings alone 81% / 10 / 10%); at 0.97 49% / 0 / 0% (alone 49% / 7 / 7%); judge p50 149 ms, p95 362 ms, 0 errors. Local E2E with real Gemini and Groq keys: see TESTING T-122.
- Notes / follow-ups: only 0.95 and 0.97 were judged (Groq free tier 100 requests/day/model). The first embed after boot timed out at 1000 ms once (cold connection). Judge model is internal (not in `/v1/models`, not a routing candidate, no price row needed); verification found the first draft had listed it in `GROQ_MODELS` with a guessed price and fixed that.
## 2026-12-31 — Native Gemini embeddings (`SEMANTIC_SIMILARITY`), threshold 0.98, cache-miss reasons in the trace
- What: the semantic cache's Gemini embedder now calls the native `embedContent` with `taskType: SEMANTIC_SIMILARITY` (new env `GEMINI_NATIVE_BASE_URL`; model id `gemini/gemini-embedding-001#semantic_similarity`, so old vectors are ignored and expire by TTL; no migration). The eval script gained `--task-type` (native `batchEmbedContents`) and an `extremes` summary. `SemanticCache.nearest()` returns the nearest row's similarity even below the threshold. The cache stage returns a semantic outcome; the trace cache stage gets `reason` (+ `similarity`/`threshold`), and the dashboard strip shows `miss · nearest 0.78 < 0.98`. Default `SEMCACHE_THRESHOLD` 0.92 → 0.98. The playground paraphrase pair now uses "Which city is the capital of France?" (the old wording scored 0.9741).
- Why: obvious paraphrases missed ("capital of india?" vs "what is capital of India?" = 0.777 on the OpenAI-compatible endpoint, which cannot pass a task type). Decision: ADR-047.
- Files: `apps/gateway/src/{config,trace}.ts`, `cache/{embedder,setup,stage}.ts` (+ tests), `routes/chat.ts`, `cache/cache.integration.test.ts`; `packages/semcache/src/{semantic,index}.ts`, `integration.test.ts`, `eval/{run.ts,run.test.ts,README.md,results/gemini-embedding-001-semantic_similarity.json}`; `apps/dashboard/src/api/trace.ts` (+ test), `pages/playground/scenarios.tsx`; docs, `.env.example`, READMEs, AGENTS.md.
- Tests: format, lint, typecheck clean; `pnpm test` → 60 files, 769/769 passed. Eval and local E2E with the real key: see TESTING.md T-116, T-117.
- Notes / follow-ups: the owner's rule "0 wrong hits + 0.01 margin" cannot be met: the highest negative scores 0.9975 (argument swap), so 0.98 was chosen (27% hit rate vs 11% before, 1 wrong hit vs 0). Next: a lexical/argument-order guard or a reranker; override with `SEMCACHE_THRESHOLD`. Semantic hits cost ~430 ms of embed time.

---

## 2026-12-31: Playground sessions bound to a session id instead of an IP (fixes prod 401s)
- What: every playground Send returned `401 playground_session_required` and the page asked to verify again. Render logs showed `remoteAddress` changing between the session request and the next call (13.201.90.202 → 3.6.41.195 → 13.126.182.254, Vercel's AWS egress IPs) with `TRUST_PROXY_HOPS` at both 2 and 3: behind Vercel → Cloudflare → Render the gateway cannot see the visitor's IP. User chose option A of three (session-bound / Vercel secret header / log and re-tune hops). The `gk_play` cookie now carries a random 16-byte session id instead of an IP hash; the chat window (`pg-chat`, `PLAYGROUND_IP_RPM`, name kept) is keyed by it; session creation keeps its per-IP cap. Old IP-bound cookies are refused (visitors re-verify once). ADR-046 amended with the rejected alternatives. `render.yaml` `TRUST_PROXY_HOPS` set to 3 to match production (not load-bearing now). Earlier 503s ("playground is temporarily unavailable") were a separate cause: `DEMO_API_KEY` on Render did not resolve to a demo-plan `debug_trace` key; fixed by creating one on Neon (public stats then returned 200).
- Files: `apps/gateway/src/routes/playground.ts`, `apps/gateway/src/routes/web.integration.test.ts`, `render.yaml`, `apps/gateway/README.md`, `AGENTS.md`, `docs/DESIGN_DECISIONS.md`, `docs/ARCHITECTURE.md`, `docs/API_DOCUMENTATION.md`, `docs/DATABASE_DESIGN.md`, `docs/LIMITATIONS.md`, `docs/TRADEOFFS.md`, `docs/INTERVIEW_PREP.md`, `docs/TESTING.md`.
- Tests: `web.integration.test.ts` 17/17 (new: same cookie from another IP → 200 and counted in the same window; fresh session gets its own allowance; legacy `ip` cookie → 401). Typecheck and lint clean.

## 2026-12-31: Fix the dashboard build on Vercel
- What: the first Vercel build failed with `tsc: command not found`. With Root Directory `apps/dashboard`, Vercel found no lockfile, ran a plain `npm install` in that folder, and so missed the workspace-root `typescript`. `@types/node` (needed by `vite.config.ts`) was missing for the same reason. Both are now declared as dashboard devDependencies (pinned to the root versions). `vercel.json` sets `installCommand` (`npx pnpm@12.23.0 install --frozen-lockfile --filter @gatekeeper/dashboard...`), `buildCommand` and `outputDirectory`, so Vercel builds from the committed lockfile.
- Files: `apps/dashboard/package.json`, `apps/dashboard/vercel.json`, `apps/dashboard/README.md`, `pnpm-lock.yaml`.
- Tests: reproduced the Vercel build in a clean `node:26` container (repo copy without `node_modules`, run from `apps/dashboard`); install, `tsc` and `vite build` pass and produce `dist/`. Dashboard typecheck and 20/20 tests pass; Prettier clean.

## 2026-12-30: Week 4 part 1, dashboard, playground and `gk/auto` (built locally)
- What: `gk/auto` router (`routing/auto.ts`); `x-gatekeeper-trace` (`trace.ts`) and the `debug_trace`-only `x-gatekeeper-fault: provider_down`; `server-timing` on every chat response; `GET /api/health/providers`; GitHub OAuth login with signed cookies (`auth/session.ts`, `routes/auth.ts`, `auth/admin-guard.ts`, `ADMIN_DEV_LOGIN` for local dev) and the admin API also at `/api/admin/*`; the stats API and request log (`routes/stats.ts`, `/api/stats/*`, `/api/usage`, `/api/public/stats/*`); playground protection (`routes/playground.ts`: Turnstile, `gk_play` cookie, `limits/ip-limiter.ts`, `TRUST_PROXY_HOPS`); the `demo` plan now allows both tiers (`max_tokens` ≤ 1024); the seed creates a demo tenant and prints `DEMO_API_KEY`; `apps/dashboard` (React + Vite + Recharts: overview, requests, tenants and keys, health, public demo view, playground with scenarios and an animated trace).
- Why: Week 4 goals: make the invisible pipeline visible (playground, dashboard) and expose cost, latency and cache numbers.
- Decisions: ADR-042 (`gk/auto`), ADR-043 (trace and fault header; `server-timing` finally implemented, it was in the spec but never built), ADR-044 (dashboard auth; implements ADR-016, amends ADR-028), ADR-045 (stats API), ADR-046 (playground protection; user decision 2026-12-30: the demo budget is $5/month, not $1/day).
- Files: `apps/gateway/src/**` (`routing/auto.ts`, `routing.ts`, `plans.ts`, `trace.ts`, `routes/{chat,auth,stats,playground,provider-health}.ts`, `auth/*`, `limits/ip-limiter.ts`, `config.ts`, `cli/seed.ts`, `app.ts`), `apps/dashboard/**`, `.env.example`, `render.yaml`, `docker-compose.yml`, `docs/*`, `README.md`, `AGENTS.md`. No migration.
- Review (GPT): (1) IP trust: `X-Forwarded-For` handling is documented (hop count, why spoofing on direct access gives no extra capacity), not changed; (2) a `DEMO_API_KEY` of a non-demo tenant would have exposed a real tenant's key and stats through public routes: it must now be a demo-plan `debug_trace` key (503 / 404 otherwise); (3) the failure predicate missed streams that failed after the first byte (HTTP 200 with an `error_code`): one shared predicate, client aborts excluded; (4) `saved_micros` rounding differed from billing: per-row `ceil`, so overview equals the sum of buckets; (5) the Requests page could show a stale response after filters changed: responses are now matched to the latest request; (6) the playground fetched `/models` before the session existed: it waits for the session; (7) timeseries series were keyed by tenant name, merging same-named tenants: keyed by tenant id; (8) `server-timing` was in the spec but not emitted: implemented.
- Tests: register rows T-099 to T-110 (see [TESTING.md](TESTING.md)). `pnpm format:check`, `pnpm lint`, `pnpm typecheck` clean; `pnpm test` 746/746 across 59 files (20 dashboard tests); `test:compat` 13/13; `test:system` 8/8; dashboard build OK; local end-to-end run with gateway + mock provider passed (details in the TESTING results).
- Notes / follow-ups: not deployed yet (Vercel project, Render env vars, GitHub OAuth app, Turnstile site key and the demo key come next); OTel spans, k6, the chaos run, the demo video and the README GIF are still open. Limitations added: per-replica breaker view, fixed-window IP limit, heuristic router, no playground in default compose, unsplit ~765 kB dashboard bundle.
## 2026-12-29: Week 3, caches and guardrails (built locally)
- What: `packages/pii-scrub` (detectors for cards/Luhn, Aadhaar/Verhoeff, PAN, emails, phones, secrets; per-request reversible placeholders; streaming restorer); `packages/semcache` (canonical keys, eligibility, exact Redis cache, pgvector semantic cache, entry builder and stream accumulator, SSE replay) plus `eval/` (100-item paraphrase set, `pnpm eval:semcache`); migration 0005 (`semantic_cache`, HNSW); gateway `cache/*` (stage, setup, embedder), `guardrails/*` (input masking and injection scoring, output restore and leak check, cache gate, `response_format` validation), `routes/chat-replay.ts`; `x-gatekeeper-cache` header and `no-store`; mock-provider embeddings changed to bag-of-words feature hashing; env, compose and docs updates.
- Why: Week 3 goals: cheaper repeat requests and guardrails on input and output.
- Decisions: ADR-034 (exact cache), ADR-035 (semantic cache), ADR-036 (PII masking, refines ADR-012), ADR-037 (injection heuristics), ADR-038 (`response_format` validation), ADR-039 (cache failure policy), ADR-040 (hit costs $0, takes a rate-limit token), ADR-041 (threshold 0.92 and embed timeout 1000 ms, from measurement; amends ADR-011 and ADR-035). `semantic_cache` deviates from the original plan: `context_hash` replaces `sys_hash`, and there is no `masked_prompt`.
- Review, round 1 (GPT): placeholder/key mismatch on split text parts; a card missed after a long number; a quadratic divider regex; the semantic cache ignoring `name` on messages; relaxed-order HNSW scan missing the exact re-sort; malformed schemas; multi-choice chunks; ambiguous eval pairs.
- Review, round 2 (GPT): raw provider PII cached; a semantic leak with masking off; an invalid stream seeding a cache hit; a stalled Postgres lookup; SSE reordering; JSON-unsafe placeholder restore; stores after close; missing headers on error responses.
- Tests: register rows T-085 to T-096 (see [TESTING.md](TESTING.md)). `pnpm test` 662/662 across 45 files, `test:compat` 13/13, `test:system` 8/8, compose smoke and live checks pass. Injection corpus: 42/47 detected (89.4%), 1/47 false positive (2.1%).
- Notes / follow-ups: the paraphrase evaluation with Gemini has run (100 items, 200 queries): hit rate 21% / 11% / 4% / 1% at 0.90 / 0.92 / 0.95 / 0.98, wrong hits 1 at 0.90 (simple vs compound interest) and 0 above; embed latency p50 440 ms, p95 859 ms from India. Result: ADR-041 changed the defaults to `SEMCACHE_THRESHOLD` 0.92 (was 0.95) and `SEMCACHE_EMBED_TIMEOUT_MS` 1000 (was 80). Two eval script fixes: Gemini's OpenAI-compatible embeddings omit `data[].index` (response order is used, with a test), and a 429 without `Retry-After` waits 60 s for the free-tier quota, with latency sampling starting in a fresh quota window. Ship #3 is pending (set `GEMINI_API_KEY` on Render to enable the semantic cache). The LLM injection classifier is deferred (cut line).
- Pre-existing bug found and fixed (from Week 1/2 code): `app.close()` hung when a stream finished during shutdown, because `server.close()` only closes connections that are idle at that instant and the stream's keep-alive connection stayed open until its keep-alive timeout (a deploy's SIGTERM would wait too). `app.ts` now sweeps idle connections every 100 ms from `preClose` until the server has closed (T-098).

## 2026-12-29: Week 2, reliability, routing, limits and budgets (built locally)
- What: `packages/providers` (OpenAI-compatible client with `embeddings()`, native Anthropic translation, `withRetries`, `CircuitBreaker`); `packages/ratelimit` (`admit.lua`, `reconcile.lua`, sliding window, `LocalBucket`, fixed-point tokens); gateway plans, model metadata, routing with `gk/cheap|fast|smart` aliases and tiers, `runCandidates` (retries, fresh breaker permit per call, fallback before the first byte, pre-commit stream buffering), `POST /v1/embeddings`, admission with reserve then reconcile, Redis rebuild/degraded/recovery, `x-ratelimit-*`, `x-gatekeeper-model`, `x-gatekeeper-fallback`; migration 0004 (Week 2 prices); mock-provider `/v1/embeddings` and a second mock provider (`mockb`); env, `render.yaml` and compose updates.
- Why: Week 2 goals: provider resilience, routing policy, and limits and budgets that hold across replicas.
- Decisions: ADR-029 (adapter-boundary translation), ADR-030 (retries, breaker, fallback), ADR-031 (routing, plans), ADR-032 (embeddings), ADR-033 (limiter and budgets). Refines ADR-007, ADR-009, ADR-013; ADR-015's pub/sub invalidation was not built.
- Files: `packages/providers/**`, `packages/ratelimit/**`, `apps/gateway/src/**` (`plans.ts`, `models.ts`, `routing.ts`, `latency.ts`, `routes/*`, `limits/*`, `config.ts`), `apps/mock-provider/**`, `db/migrations/0004_week2_prices.sql`, `.env.example`, `render.yaml`, `docs/*`, `README.md`, `apps/gateway/README.md`.
- Also: `tests/system` (3-replica limits and budget, provider outage fallback with a killed process) with `pnpm test:system` and a CI `system` job; Dockerfile and `.dockerignore` now include `packages/ratelimit` and the `tests/system` manifest (the compose smoke caught the missing package).
- Review: every unit went through a GPT code review; fixed findings included stale breaker permits releasing a half-open probe, Lua writes before failing commands, float token drift vs `LocalBucket`, role-only chunks committing a stream, retries bypassing an open breaker, replay deleting newer deltas, admission resuming before outage spend was replayed, and a reservation leaking when the abandon timer won the race. Exactly-once reservation IDs were judged too heavy for now (documented in LIMITATIONS: fail-closed over-count).
- Tests: register rows T-068 to T-084 (see [TESTING.md](TESTING.md)). On an idle machine: 459/459 unit + integration, 12/12 compat, 8/8 system, compose smoke and live 429/alias/embeddings checks pass.
- Notes / follow-ups: Ship #2 is pending Upstash (`REDIS_URL` in Render), a redeploy and a short post. The Anthropic adapter is fixture-only. The sliding window is not wired until Week 4. Limitations added: per-replica breakers and EWMA, ambiguous-timeout over-count, small rebuild and handoff windows, 30 s budget-change lag.


## 2026-12-29: Ship #1, the gateway is live on Render + Neon
- What: deployed through the `render.yaml` Blueprint (free, virginia) with the Neon direct connection (us-east-1). Production tenant and key created with the admin CLI against Neon. README: real CI badge and live URL. Fixed the merged step 3/4 lines in the deploy section.
- Why: Week 1 milestone; a deployed, measurable gateway.
- Files: `README.md`, `AGENTS.md` (Plan ticks), `docs/{TESTING,IMPLEMENTATION_LOG}.md`.
- Tests: the first CI run on GitHub succeeded. Production checks: `/healthz` and `/readyz` 200, 401 without a key, `/admin` 404, `/v1/models` and a chat completion 200 with a key.
- Notes / follow-ups: the free instance sleeps after 15 minutes idle. The short LinkedIn post is still to do. Upstash joins in Week 2.

## 2026-12-01: Step 9, deployment config for Ship #1 (Render + Neon)
- What: `gateway` is now the last Dockerfile stage (Render builds the final stage) and sets `HOST=0.0.0.0`; `render.yaml` Blueprint (free web service, virginia, Docker, `/healthz`, `autoDeployTrigger: checksPass`, secrets via `sync: false`, no `ADMIN_TOKEN`); README "Deploy your own" section, CI badge and live-URL placeholders; ADR-028 (supersedes ADR-017's region); LIMITATIONS, ARCHITECTURE §6a, `.env.example` and AGENTS.md updated.
- Why: reproducible, reviewable deploy; correct bind address; TLS to Neon verified.
- pg TLS findings: `pg` 8.23.1 / `pg-connection-string` 2.14.1 treat `sslmode=require` as `verify-full` (`ssl: {}`, so Node verifies against system CAs) but emit a deprecation warning; `sslmode=verify-full` gives the same config without the warning. `channel_binding=require` is parsed and ignored (needs `enableChannelBinding`). No code change.
- Files: `Dockerfile`, `render.yaml`, `README.md`, `AGENTS.md`, `.env.example`, `docs/{DESIGN_DECISIONS,LIMITATIONS,ARCHITECTURE,TESTING,IMPLEMENTATION_LOG}.md`.
- Tests: format, lint, typecheck, `pnpm test` (24 files, 314 tests) pass; T-065 to T-067 pass.
- Notes / follow-ups: Ship #1 is not ticked until the real deploy. The repo has no remote yet (CI badge placeholder `OWNER/REPO`). `render.yaml` was not validated by the Render CLI (not installed); fields were checked against the Blueprint spec. Upstash URL joins the Blueprint in Week 2.

## 2026-11-30 — Step 8: zero-key `docker compose up`
- What:
  - **Images:** one root `Dockerfile` with `gateway` and `mock-provider` targets on `node:26.13.1-slim` (a single `ARG NODE_IMAGE`). There is no compile step, because Node runs the `.ts` sources directly. Dependencies come from `pnpm install --frozen-lockfile --prod --filter <app>...` (not `pnpm deploy`, because Node won't strip types under `node_modules`). Both images run as the non-root `node` user with an exec-form `CMD`.
  - **`.dockerignore`:** excludes `.env` files at any depth, as well as tests and test-support code.
  - **Compose:** `docker compose up` starts Postgres, Redis, the mock-provider (internal only) and the gateway (`127.0.0.1:8080`, migrates on boot). Then a one-shot `seed` service prints a new random key (`docker compose logs seed`). `GROQ_API_KEY` and `ADMIN_TOKEN` are optional pass-throughs. Host ports can be overridden with `GK_*_PORT`.
  - **Postgres healthcheck:** now uses TCP.
  - **CI:** a `docker` job runs `scripts/compose-smoke.sh`, which waits for every service to be healthy and for seed to exit 0. It probes the actual published loopback address, masks the key only on GitHub Actions, and redacts `gk_…` from any log dump.
- Why: Plan item "`docker compose up`… with zero API keys"; ADR-027.
- Decisions approved by the owner: a seed service prints a random key (not a fixed demo key); plain `up` starts everything; Groq is optional; CI builds and runs a smoke test.
- Review (GPT-6.2-sol): 7 findings; 5 fixed as proposed, 2 fixed partially.
  - Fixed:
    1. The Unix-socket `pg_isready` could pass on the init server.
    2. Nested `.env` files could reach the images.
    3. The smoke script printed the key outside CI and in failure dumps.
    4. The script could probe the wrong port.
    5. The smoke run skipped Redis and used `--no-deps`.
  - Fixed partially:
    - Docker Engine older than 28 can expose localhost-published ports to the LAN: documented "Engine 28+ recommended" rather than moving DB ports into an override, because the dev loop needs them.
    - Image pinning: pinned an exact Node tag rather than a digest; digest pinning is deferred until Renovate or Dependabot.
- Notes:
  - Compose reads the repo's `.env` for interpolation, so a developer's own `GROQ_API_KEY` there enables Groq models (opt-in, documented).
  - Each `up` adds a new key to the `local-dev` tenant.
  - The `seed` service builds its own copy of the gateway image tag (same cached layers).

---

## 2026-11-30 — Step 7: OpenAI SDK compatibility suite
- What: a new workspace package, `tests/compat`, with `openai` pinned at 7.65.0. It runs black-box: it starts the real mock-provider and gateway as child processes on port 0, reads the bound port from their startup log, waits for `/readyz`, and creates a fresh tenant and key for each run against `TEST_DATABASE_URL` (or the local docker DB; never `DATABASE_URL`). It covers:
  - `models.list`;
  - non-stream create, with the `x-request-id` header and the echo of a caller-supplied id;
  - a stream with `include_usage`;
  - the `stream()` helper and `finalChatCompletion()`;
  - abort through both the raw iterator and the helper, each producing a `client_closed_request` row;
  - typed errors: 401 `AuthenticationError`, unknown model, and 413;
  - a wire-level check that the response is `text/event-stream` ending with exactly one `data: [DONE]`;
  - exactly one usage row per request, scoped to the tenant and key.
- Commands: `pnpm test:compat` (also in CI) and an opt-in `pnpm test:compat:live` (Groq free tier, 2 requests).
- Why: Plan item "the official `openai` SDK works by changing only `baseURL`"; ADR-026.
- Decisions approved by the owner: black-box child processes, a separate command, and an opt-in live Groq test.
- Review (GPT-6.2-sol): 6 findings, all fixed.
  1. Backslash entry paths would break on Linux CI (high).
  2. The live run could migrate and write to the `.env` `DATABASE_URL` (high).
  3. Teardown ordering could leak fixtures or child processes.
  4. A port race in readiness.
  5. A stream missing `[DONE]` still passed.
  6. Usage checks could pass when a request was billed twice.
- Gateway changes: `PORT` now accepts 0 (ephemeral port), and the mock logs its actual bound port. No compatibility bugs were found in the gateway.
- Notes:
  - With the SDK's raw `for await` stream, an abort ends iteration silently; only the `stream()` helper throws `APIUserAbortError`.
  - On Windows, `child.kill()` is a hard kill, so the suite does not exercise graceful shutdown.

---

## 2026-11-30 — Step 6: usage rows with tokens, cost, TTFT, latency and overhead
- What:
  - **Prices:** migration `0002` seeds `model_prices` (Groq list prices checked 2026-11-30, mock prices, and Ollama at 0). Add prices with `pnpm admin price:set`. The gateway refuses to boot if a configured model has no price. The price book refreshes every 5 min and uses the latest row with `effective_from <= ts`.
  - **Cost:** integer micro-dollars, computed with BigInt and rounded up (`ceil`). It stays a `bigint` all the way to the insert and is clamped at 2^63−1 with a warning. The list price is recorded even on free tiers.
  - **Usage writer (ADR-014):** a bounded queue of 10,000 rows, flushed every 100 rows or 1 s. It backs off from 1 s up to 30 s and drops the oldest rows when full. Inserts use `ON CONFLICT DO NOTHING`.
  - **Recording:** exactly one row per authenticated chat request:
    - The row's `ts`, `row_uid` and start timer are fixed in a route-level `onRequest` hook. The handler and the route error handler share a once-only recorder, so body-parser errors (400, 413, 415) are recorded too.
    - When a stream is aborted or fails after committing, tokens are estimated (chars/4) only if output was actually seen, and the row has `usage_estimated=true`.
    - At shutdown, the gateway waits for in-flight chat requests before the writer flushes and closes, bounded by half the shutdown deadline.
  - **Migration `0003`:** adds the server-owned `row_uid`, so the unique key is now `(row_uid, ts)`, plus a non-unique `request_id` index. It also adds a CHECK for millisecond precision on `model_prices.effective_from`.
- Why: Plan item "Usage rows with tokens, cost, TTFT, latency and overhead"; ADR-025 (and a note on ADR-010).
- Decisions approved by the owner:
  - seed prices by migration and the CLI;
  - refuse to boot when a price is missing;
  - record the list price;
  - estimate tokens with chars/4 on abort.
- Review (GPT-6.2-sol): 6 findings, all fixed.
  1. Requests reusing a caller's `x-request-id` were silently deduplicated (high).
  2. Shutdown could close the writer before a stream recorded its row (high).
  3. Body-parser errors produced no row, and `ts` excluded auth and upload time.
  4. A stream failing after only a role chunk got an estimated cost.
  5. Costs above `Number.MAX_SAFE_INTEGER` were recorded as 0.
  6. Sub-millisecond `effective_from` precision was lost.
- Tests: 313 pass; the live run is in `TESTING.md`.
- Notes:
  - A client that disconnects during the upload is recorded as 499 `client_closed_request` after a 5 s grace period; during shutdown this row can be missed (`LIMITATIONS.md`).
  - The `cost_micros` field in the "chat completed" log line is now a string.

---

## 2026-11-29 — Step 5: tenants, API keys, auth, migrations, admin API and CLI
- What:
  - **Migrations:** a hand-written runner (`apps/gateway/src/db/migrate.ts`). It takes an advisory lock, records each file's SHA-256 checksum (after CRLF→LF), and runs each file in its own transaction. It runs from `pnpm db:migrate` and at gateway boot. With `MIGRATE_ON_BOOT=false`, the gateway refuses to start if migrations are pending.
  - **Schema:** `0001_init.sql` creates `tenants`, `api_keys`, `model_prices` and `usage`. `usage` is partitioned by month with a default partition. `gk_ensure_usage_partitions(n)` runs at boot and daily under a try-lock, and moves rows stuck in the default partition.
  - **Keys and auth:** keys are `gk_` + 32 random bytes; only the SHA-256 hash and an 8-character prefix are stored. Auth runs on every `/v1/*` route through an encapsulated Fastify scope. Caches: a positive LRU (30 s) and a separate negative cache (5 s, 1,000 entries), with concurrent misses coalesced and eviction on revoke. Every failure gets 401 `invalid_api_key` with `www-authenticate`. A DB error on a cache miss gives 503.
  - **`last_used_at`:** batched every 60 s and flushed on shutdown.
  - **Readiness:** `/readyz` checks Postgres.
  - **Admin API:** `/admin/*` behind `ADMIN_TOKEN` (constant-time compare; 404 when unset). Covers tenant create, list, get and patch, and key create (shown once, `no-store`), list and revoke.
  - **CLI:** `pnpm admin …` and `pnpm db:seed` connect to Postgres directly.
  - **CI:** a Postgres service.
- Why: Plan item "tenants and hashed API keys, admin endpoint/CLI, `401`"; ADR-024.
- Decisions approved by the owner: auth is always on with no bypass; the CLI talks to the DB; migrations run on boot and by command.
- Review (GPT-6.2-sol): 8 findings, 7 fixed.
  - Fixed:
    1. An auth bypass through router normalisation (high).
    2. Revoke missed by an uppercase UUID or an in-flight lookup.
    3. Rows in the default partition blocking partition creation.
    4. Inconsistent boot partition lock.
    5. A lost `last_used_at` batch at shutdown.
    6. Parallel test runs deleting each other's fixtures.
    7. A CLI out-of-range int returning exit 1.
  - Declined: making the missing-key message identical to the invalid-key one. The status, code and challenge are already identical, and the wording reveals nothing.
- Tests: 247 pass; the live run is in `TESTING.md`.
- Notes: `0001_init.sql` was edited after it had been applied locally during development, so the local DB was reset. From now on, applied migrations are never edited.

---

## 2026-11-29 — Step 4 follow-up: live Groq verification
- What:
  - Groq's default models are now `openai/gpt-oss-20b` and `openai/gpt-oss-120b`. The Llama models were retired for free and dev tiers on 2026-08-16 and returned 404.
  - TTFT now counts the first `reasoning` or `reasoning_content` delta. Before this, gpt-oss streams recorded TTFT at the first answer token, after the reasoning.
- Why: verify the passthrough against a real provider before Ship #1.
- Files: `apps/gateway/src/config.ts`, `catalogue.ts`, `catalogue.test.ts`, `routes/chat.ts`, `chat.test.ts`, `apps/gateway/README.md`, `.env.example`, `docs/API_DOCUMENTATION.md`.
- Tests: 168 pass, lint and typecheck clean. The live Groq run passed (see `TESTING.md` T-018).
- Notes: provider model retirements need a `GROQ_MODELS` update. Ollama is still not live-tested.

---

## 2026-11-29 — Step 4: chat passthrough
- What:
  - `packages/sse-proxy`: an incremental WHATWG SSE parser with raw-byte events, control blocks and a bounded, linear scan; a backpressure-aware writer.
  - `packages/providers`: an OpenAI-compatible fetch client with headers, idle and total timeouts, abort, and typed, structured-only upstream errors.
  - Gateway:
    - a provider catalogue with prefixed model ids (mock/groq/ollama, each enabled by env);
    - `GET /v1/models`;
    - `POST /v1/chat/completions`, normal and streaming;
    - pre-first-byte error mapping and post-first-byte error events;
    - client abort → upstream abort;
    - `include_usage` injection and filtering;
    - per-request metrics log (tokens, TTFT, latency, upstream, downstream wait, overhead) via `recordUsage`;
    - `.env` loading through `node --env-file-if-exists`.
- Why: This is the core path every later feature (auth, limits, cache, fallback, PII) plugs into.
- Files: `packages/sse-proxy/*`, `packages/providers/*`, `apps/gateway/src/{catalogue,usage,sanitize,timing}.ts`, `src/routes/{chat,models}.ts` and tests; `config.ts`, `app.ts`, `errors.ts`, `package.json`, `README.md`; `.env.example`.
- Tests: 167 pass (3 runs). Live against the mock — see TESTING.md.
- Decisions: ADR-023. User choices: prefixed model ids; provider 429 → 503 with `Retry-After`; mock-only live testing for now.
- Review (gpt-6.2-sol) found 9 issues, all fixed:
  - provider error text (which could echo keys or prompts) reached clients and logs; now structured-only and redacted;
  - the parser could exceed its event limit and rescanned partial lines quadratically;
  - no parser flush at EOF lost a CR-terminated `[DONE]`;
  - dropping the first usage-only event committed HTTP 200 early;
  - a stalled error body turned a 429 into a 504;
  - escaped JSON keys bypassed usage and error detection;
  - heartbeats were stripped;
  - client backpressure was counted as provider time;
  - rejected requests had no metrics.
- Notes / follow-ups:
  - Groq and Ollama not live-tested (the Plan item stays unticked until they are).
  - Partial usage on abort is null (Step 6).
  - Live check showed the gateway correctly does not pass client `x-mock-*` headers upstream.

## 2026-11-29 — Step 3: gateway skeleton
- What: `apps/gateway` on Fastify 5.12.8: zod config validated at boot (exit 1 listing every bad variable), `buildApp()` (no listen, testable via `inject`), OpenAI-shaped errors for every path, validated/echoed `x-request-id`, pino JSON logs with auth headers redacted (pino-pretty in dev on a TTY), `/healthz` (liveness) and `/readyz` (parallel checks with timeouts; 503 when draining), graceful shutdown on SIGTERM/SIGINT.
- Why: Everything after this (chat routes, auth, limits) plugs into this app. Errors must parse with the OpenAI SDK, and deploys must not cut requests in flight.
- Files: `apps/gateway/{package.json,README.md}`, `src/{config,errors,app,main}.ts`, `src/routes/health.ts`, `src/{config,app}.test.ts`; removed placeholder `src/index{,.test}.ts`; `.env.example` (`# gateway`); `AGENTS.md` Commands.
- Tests: 86 pass; live checks incl. real Ctrl-C shutdown → exit 0 — see TESTING.md.
- Decisions: ADR-022 (error contract, request ids, shutdown).
- Review (gpt-6.2-sol) found 8 issues, all fixed:
  - a readiness check that threw synchronously could crash the process (an unhandled rejection);
  - 5xx `ApiError` messages leaked;
  - Fastify framework errors and the closing 503 bypassed the OpenAI shape and request id;
  - any `SyntaxError` became a 400;
  - 503 collapsed to 500 and `Retry-After` was dropped;
  - a probe in flight could report ready after draining began;
  - timeouts above 2^31−1 became 1 ms;
  - the unref'd shutdown timer let the process exit 0 before `close()` finished.

  I also stopped internal `FST_ERR_*` codes from leaking (`invalid_url` / `invalid_request`).
- Notes / follow-ups: `/readyz` has no checks yet (Postgres joins in Step 5, Redis in Week 2). `main.ts` has no automated test; it was verified manually.

## 2026-11-29 — Step 2: mock-provider
- What: `apps/mock-provider`, a deterministic OpenAI-compatible fake on raw `node:http`. `POST /v1/chat/completions` (stream and non-stream, `include_usage`), `GET /v1/models`, `/_mock/stats` (+ reset). Fault knobs via env (`MOCK_*`) and per-request headers (`x-mock-latency-ms`, `-chunk-delay-ms`, `-chunks`, `-status`, `-retry-after`, `-hang`, `-fail-after-chunks`, `-omit-usage`).
- Why: All gateway work (streaming, abort, retries, breaker, fallback, overhead benchmarks) must be testable at $0 and reproducibly, with failures injected on demand.
- Files: `apps/mock-provider/{package.json,tsconfig.json,README.md}`, `src/{server,main,behaviour,completion,sse}.ts` + 3 test files; `.env.example` (`# mock-provider` section).
- Tests: 57 pass; live abort/fault/413 checks — see TESTING.md.
- Decisions: raw `node:http` instead of Fastify so socket timing, backpressure and deliberate connection kills stay explicit (ADR-021).
- Review (gpt-6.2-sol) found 8 issues, all fixed: unbounded `x-mock-chunks` could exhaust memory (now ≤ 10 000, frames generated lazily); fault streams could send `finish_reason`/usage before dying (now never); flush could hang on a pipelined close; 413 could be counted as `completed`; stats reset raced in-flight requests (generation counter); assistant tool-call messages without `content` were rejected; delays > 2^31−1 became 1 ms timers; malformed UTF-8 was accepted.
- Notes / follow-ups: deferred `tool_calls` responses, `/v1/embeddings`, random error-rate mode — add when the gateway needs them.

## 2026-11-29 — Step 1: monorepo scaffold
- What: Node 26.13.1 LTS + pnpm 12.23.0 installed. pnpm workspace (`apps/*`, `packages/*`), strict `tsconfig.base.json`, ESLint (type-aware) + Prettier + Vitest, placeholder `apps/gateway` with one smoke test, `docker-compose.yml` (pgvector/pgvector:pg18, redis:8-alpine), `.env.example`, GitHub Actions CI (format, lint, typecheck, test).
- Why: Every later step needs a runnable, checked workspace and local databases.
- Files: `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.nvmrc`, `tsconfig.base.json`, `tsconfig.json`, `eslint.config.js`, `.prettierrc.json`, `.prettierignore`, `.editorconfig`, `.gitattributes`, `vitest.config.ts`, `docker-compose.yml`, `.env.example`, `.github/workflows/ci.yml`, `apps/gateway/*`; docs updated.
- Tests: see TESTING.md results for 2026-11-29 (all pass).
- Decisions: ADR-020 (native type stripping). TypeScript pinned to 6.0.3 because typescript-eslint 8.74 supports < 6.1. Host ports 15432/16379 because Windows reserves 56035–56634, which broke the first choice (56379). Markdown excluded from Prettier to keep hand-formatted tables intact.
- Notes / follow-ups: CI hasn't run on GitHub yet (no repo/remote); the Plan checkbox stays unticked until the first green CI run. Code review (gpt-6.2-sol) found the DB ports bound to `0.0.0.0` with unauthenticated Redis; fixed by binding to `127.0.0.1`.

## 2026-11-29 — Architecture and documentation structure
- What: Agreed the architecture (requirements, components, schema, API, technology choices, failure modes, testing strategy) and recorded 19 ADRs. Created the documentation structure, `CLAUDE.md` (engineering guidelines), `README.md`, `.gitignore`, a root `package.json`, and `tests/` for system-wide tests.
- Why: Approve the design before writing code; keep decisions and rejected alternatives traceable.
- Files: `README.md`, `CLAUDE.md`, `AGENTS.md` (synced to decisions), `.gitignore`, `package.json`, `tests/README.md`, `docs/*.md`.
- Tests: none (documentation only).
- Notes / follow-ups: local Node is v18.12.1 (end-of-life) and pnpm isn't installed; both are needed before scaffolding.
