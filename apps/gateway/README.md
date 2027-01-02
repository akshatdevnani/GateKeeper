# @gatekeeper/gateway

Fastify server for the Gatekeeper gateway: config, logging, request ids, OpenAI-shaped errors, health/readiness, graceful shutdown, auth, usage rows, and the chat and embeddings routes with routing, retries, breakers, fallback, rate limits and budgets, plus Week 3 input/output guardrails and the exact and semantic caches.

## Run

```powershell
pnpm --filter @gatekeeper/gateway dev       # watch mode
pnpm --filter @gatekeeper/gateway start     # no watch
pnpm --filter @gatekeeper/gateway typecheck
```

Node 26 runs the TypeScript directly; there is no build step.

## Environment

Validated with zod at startup. If any value is invalid the process prints every problem to stderr and exits with code 1 before listening.

| Variable                     | Default     | Notes                                                    |
| ---------------------------- | ----------- | -------------------------------------------------------- |
| `HOST`                       | `127.0.0.1` | Bind address                                             |
| `PORT`                       | `8080`      | 1–65535                                                  |
| `LOG_LEVEL`                  | `info`      | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |
| `NODE_ENV`                   | `development` | `development`, `test`, `production`. Pretty logs only in development on a TTY |
| `BODY_LIMIT_BYTES`           | `4194304`   | Max request body (min 1024); larger gets `413`           |
| `SHUTDOWN_TIMEOUT_MS`        | `10000`     | Force exit if graceful close takes longer; 1–2147483647 (Node timer max) |
| `READINESS_CHECK_TIMEOUT_MS` | `2000`      | Per-check timeout for `/readyz`; 1–2147483647            |
| `DATABASE_URL`               | required    | `postgres://` or `postgresql://`. Local: `postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper`; Neon needs `?sslmode=require`. The gateway refuses to start without it |
| `DATABASE_POOL_MAX`          | `10`        | Pool size                                                |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000`   | Per-statement timeout (not applied to migrations)        |
| `MIGRATE_ON_BOOT`            | `true`      | `true`/`false`/`1`/`0`. `false`: only check the schema and exit 1 if migrations are pending (run `pnpm db:migrate`) |
| `ADMIN_TOKEN`                | –           | Min 32 chars. Enables `/admin/*` and `/api/admin/*` with a bearer token; unset = token access is off |
| `SESSION_SECRET`             | –           | Min 32 chars. Signs the dashboard session and playground cookies; rotating it logs everyone out |
| `DASHBOARD_URL`              | –           | Dashboard origin: post-login redirect and the only `Origin` accepted for cookie-authenticated mutations |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `ADMIN_GITHUB_LOGINS` | – | GitHub OAuth login for the admin pages; all-or-none, and they need `SESSION_SECRET` and `DASHBOARD_URL`. Logins are comma-separated, case-insensitive. Callback URL: `<gateway>/api/auth/callback`. Unset = `/api/auth/*` returns 404 |
| `ADMIN_DEV_LOGIN`            | –           | **Local development only** (rejected unless `NODE_ENV=development`): `GET /api/auth/login` signs this user in without GitHub. Needs `SESSION_SECRET` |
| `DEMO_API_KEY`               | –           | `gk_` key of a `demo`-plan tenant with `debug_trace` (`pnpm db:seed` prints one). Enables `/api/playground/*` and `/api/public/stats/*`; never sent to a client. Needs `SESSION_SECRET` |
| `TURNSTILE_SECRET`           | –           | Cloudflare Turnstile secret for `POST /api/playground/session`. Required in production (without it the playground is off); skipped with a warning elsewhere |
| `PLAYGROUND_IP_RPM`          | `10`        | Playground chat requests per minute **per playground session** (the `gk_play` cookie; the name predates the switch from per-IP, ADR-046). Redis when healthy, else per-replica memory |
| `TRUST_PROXY_HOPS`           | `0`         | Reverse proxies whose `X-Forwarded-For` entry is trusted for the client IP (`0` = ignore the header). The IP only feeds the per-IP cap on playground session creation. Behind Vercel → Cloudflare → Render no hop count reaches the visitor (prod logs show rotating Vercel egress IPs with 2 and 3), so that cap is per Vercel egress IP; production uses `3` |
| `AUTH_CACHE_TTL_MS`          | `30000`     | Cache of valid API keys (also the revocation lag on other replicas) |
| `AUTH_NEGATIVE_CACHE_TTL_MS` | `5000`      | Cache of unknown/revoked keys                            |
| `AUTH_CACHE_MAX_ENTRIES`     | `10000`     | Positive cache size (negative cache is fixed at 1000)    |

Empty values are treated as unset.

### Providers

A provider is enabled only when its required setting is present (empty strings count as unset); URLs must be `http(s)`. Models are exposed with a provider prefix: `mock/mock-small`, `groq/openai/gpt-oss-20b`, `gemini/gemini-3.1-flash-lite`, `anthropic/claude-haiku-5-5`, `ollama/llama3.2`. Every catalogue model (chat and embedding) needs a `model_prices` row or the gateway refuses to boot.

| Variable | Default | Notes |
| --- | --- | --- |
| `MOCK_BASE_URL` | – | Enables `mock`, e.g. `http://127.0.0.1:4010/v1` |
| `MOCK_API_KEY` | – | Bearer token for the mock, if it requires one |
| `MOCK_MODELS` | `mock-small,mock-large` | Comma-separated |
| `MOCK_EMBEDDING_MODELS` | `mock-embed` | Embedding models served by `mock` |
| `MOCKB_BASE_URL` | – | Enables `mockb`, a second mock provider (used to test fallback) |
| `MOCKB_API_KEY` | – | Bearer token for `mockb`, if it requires one |
| `MOCKB_MODELS` | `mock-small,mock-large` | Comma-separated |
| `GROQ_API_KEY` | – | Enables `groq` |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | |
| `GROQ_MODELS` | `openai/gpt-oss-20b,openai/gpt-oss-120b` | |
| `GEMINI_API_KEY` | – | Enables `gemini` (OpenAI-compatible endpoint) |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai/` | |
| `GEMINI_MODELS` | `gemini-3.1-flash-lite,gemini-3.8-flash` | |
| `GEMINI_EMBEDDING_MODELS` | `gemini-embedding-001` | Sent with `dimensions: 768` unless the client sets one (`GEMINI_DEFAULT_DIMENSIONS`) |
| `ANTHROPIC_API_KEY` | – | Enables `anthropic` (native Messages API, translated; fixture-tested only) |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | |
| `ANTHROPIC_MODELS` | `claude-haiku-5-5,claude-sonnet-5-6` | |
| `OLLAMA_BASE_URL` | – | Enables `ollama`, e.g. `http://127.0.0.1:11434/v1` |
| `OLLAMA_MODELS` | `llama3.2` | |
| `OLLAMA_EMBEDDING_MODELS` | `nomic-embed-text` | |
| `UPSTREAM_HEADERS_TIMEOUT_MS` | `30000` | Until upstream response headers; 1–2147483647 |
| `UPSTREAM_IDLE_TIMEOUT_MS` | `60000` | Streams: max silence between upstream chunks |
| `UPSTREAM_TOTAL_TIMEOUT_MS` | `120000` | Non-stream: the whole call including the body |

### Resilience (ADR-030)

| Variable | Default | Notes |
| --- | --- | --- |
| `UPSTREAM_DEADLINE_MS` | `60000` | Overall budget for starting attempts across retries and fallbacks |
| `RETRY_MAX` | `2` | Retries per candidate (0–10); 3 calls by default |
| `RETRY_BASE_MS` | `200` | Backoff base; full jitter, `Retry-After` honoured |
| `RETRY_CAP_MS` | `2000` | Backoff ceiling |
| `BREAKER_FAILURES` | `5` | Counted failures within the window that open a provider's breaker (1–1000) |
| `BREAKER_WINDOW_MS` | `30000` | Failure window |
| `BREAKER_COOLDOWN_MS` | `15000` | Open time before a single half-open probe |

### Redis and limits (ADR-033)

| Variable | Default | Notes |
| --- | --- | --- |
| `REDIS_URL` | – | `redis://` or `rediss://` (Upstash). Unset = local per-replica limits, `/readyz` shows `redis: disabled` |
| `REDIS_COMMAND_TIMEOUT_MS` | `100` | A slower Redis call counts as a failure and switches the replica to degraded mode |
| `GATEWAY_REPLICAS` | `1` | 1–1000. Divides `rpm` and `burst` in local and degraded mode |

`pnpm dev` / `pnpm start` load `../../.env` (the repo root) if it exists (`node --env-file-if-exists`).

### Cache and guardrails (Week 3)

| Variable | Default | Notes |
| --- | --- | --- |
| `CACHE_EXACT_TTL_S` | `86400` | Exact-cache entry lifetime |
| `CACHE_MAX_TEMPERATURE` | `0.2` | Requests above it, or without a `temperature`, are not cached |
| `CACHE_MAX_ENTRY_BYTES` | `65536` | Larger answers are not cached (min 1024) |
| `SEMCACHE_EMBEDDING_MODEL` | `gemini/gemini-embedding-001` if configured | Public id of an embedding model. None available = semantic cache off. docker compose defaults it to `mock/mock-embed` |
| `SEMCACHE_THRESHOLD` | `0.95` | Minimum cosine similarity for a candidate; the judge confirms it (ADR-048: 81% hit, 0 wrong hits in the 200-query eval; embeddings alone give 10 wrong hits at 0.95) |
| `SEMCACHE_VERIFIER_MODEL` | `groq/qwen/qwen3.8-27b` when Groq is configured | Judge model (public id). Unresolved: every candidate is a miss (`no_verifier`) and a boot warning is logged. No new secret on Render (uses `GROQ_API_KEY`). Local: `mock/mock-small` |
| `SEMCACHE_VERIFIER_TIMEOUT_MS` | `1500` | Judge budget (measured p50 149 ms, p95 362 ms); a timeout is a miss |
| `SEMCACHE_VERIFIER_REASONING_EFFORT` | `none` for the default model | Sent as `reasoning_effort` (gpt-oss models need `low`) |
| `GEMINI_NATIVE_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | Base of the native Gemini `embedContent` call used by the semantic cache when its embedder is a `gemini/*` model (uses the Gemini provider key; tests point it at a local fake) |
| `SEMCACHE_LOOKUP_TIMEOUT_MS` | `100` | Deadline for the pgvector lookup (also its `statement_timeout`); on timeout the request goes upstream |
| `SEMCACHE_EMBED_TIMEOUT_MS` | `1000` | Slower embedding = the lookup is skipped (the answer is still stored, embedded in the background). An eligible miss can add up to this much latency (ADR-041) |
| `SEMCACHE_TTL_S` | `604800` | Semantic row lifetime; expired rows are purged daily |
| `PII_MASKING` | `on` | `off` sends prompts to providers unmasked |
| `INJECTION_THRESHOLD` | `0.8` | Score at or above which the action applies |
| `INJECTION_ACTION` | `block` | `block` = `400 policy_violation`; `log` = warn and continue |

Pipeline after admission: **input guardrails** (PII masked with reversible placeholders, then injection scored on the raw prompt; a block is `400 invalid_request_error` / `policy_violation`, usage status `rejected`, only the score and rule ids are logged) → **cache** (exact in Redis, then semantic in pgvector) → provider → **output guardrails** (placeholders restored, leak scan logged as counts, `response_format` checked on non-stream responses: a violation is `502 api_error` / `response_format_violation`, tokens billed, not cached) → asynchronous cache store.

Cache behaviour:

- `x-gatekeeper-cache: hit|semantic|miss|bypass` is set on every response that reaches the cache stage, streams included. The request header `x-gatekeeper-cache: no-store` bypasses reads and writes.
- The exact cache is bypassed when Redis is not configured or the limiter is degraded. Cache errors, embedding timeouts and semantic DB errors are logged and treated as misses; they never fail a request.
- Eligibility, keys and safety rules (tenant isolation, temperature ≤ 0.2, no tools, single-turn semantic) come from `@gatekeeper/semcache`. The exact key is built from the raw request (with the effective `max_tokens`); with PII present only the exact cache is used and the stored text is the masked one (ADR-012, refined by ADR-034 to ADR-036).
- Entries are stored only after a complete successful response (stream: `[DONE]`, `finish_reason: stop`, no client abort), in the background, never delaying the response.
- A hit costs $0: usage row with the entry's tokens, `cost_micros = 0`, `attempts = 0`, `upstream_ms` null and `cache = hit|semantic`; the budget reservation reconciles to 0. Stream hits are replayed as SSE (`toChunks`), with a usage chunk only when the client asked for it.
- Streams with PII: placeholders split across chunks are restored with a small rolling buffer; without PII the upstream bytes are forwarded unchanged.
- `POST /v1/embeddings` is not masked on purpose: masking would change the vectors callers store and search with.

## Auth, migrations and CLI

Every `/v1/*` request needs `Authorization: Bearer gk_…` (ADR-024). Keys are hashed (SHA-256); only the prefix is kept. Probes and `/admin/*` don't use tenant keys. SQL migrations in `db/migrations/` run at boot (unless `MIGRATE_ON_BOOT=false`) under an advisory lock. The CLIs connect straight to Postgres (only `DATABASE_URL` is needed):

```powershell
pnpm db:migrate                                   # apply pending migrations
pnpm db:seed                                      # local-dev tenant + a new key (printed once)
pnpm admin tenant:create --name acme --plan pro --budget-usd 5.25
pnpm admin tenant:list
pnpm admin tenant:disable --id <uuid>             # tenant:enable to undo
pnpm admin key:create --tenant <uuid> --rpm 60 --burst 10 [--name ci] [--debug-trace]
pnpm admin key:list --tenant <uuid>
pnpm admin key:revoke --id <uuid>
pnpm admin price:set --provider groq --model openai/gpt-oss-20b --input-usd-per-mtok 0.075 --output-usd-per-mtok 0.30 [--cached-input-usd-per-mtok 0.075] [--effective-from 2026-12-01]
pnpm admin price:list [--provider groq]
pnpm admin --help
```
Prices (`model_prices`) are seeded by migration 0002; `price:set` adds a new dated row (history is kept). On boot the gateway refuses to start (exit 1) if any enabled `provider/model` has no price effective now, and lists the missing pairs. The price book refreshes every 5 minutes. Every authenticated chat request writes one `usage` row through a batched writer (ADR-025).
Exit codes: 0 success, 1 error, 2 usage error. See `docs/API_DOCUMENTATION.md` for the admin HTTP API.

## Chat API

`GET /v1/models` returns the OpenAI list shape: the aliases `gk/cheap`, `gk/fast`, `gk/smart` (when a chat model exists) followed by the enabled models.

`POST /v1/chat/completions` (stream and non-stream) resolves the model through routing (explicit id or alias; plan tiers; same-tier fallback on other providers unless `x-gatekeeper-fallback: off`), forwards the body unchanged except `model` (public id → upstream id), `max_tokens` (the plan default when omitted) and, for streams, `stream_options.include_usage = true` so token counts are always known. If the client did not ask for usage, the usage-only chunk is not forwarded. Only `model`, `messages` (non-empty, each with a `role`), `stream`, `stream_options`, `n` (must be 1) and the token limits are validated; invalid input is a `400` with `param` set to the field path, an unknown model is `404 model_not_found`. Responses carry `x-request-id`, `x-gatekeeper-provider`, `x-gatekeeper-model` and `x-ratelimit-{limit,remaining,reset}-requests`. Rate-limit and budget denials are `429` (ADR-033); `POST /v1/embeddings` is described in ADR-032. Admission (limits and budget reservation) runs before routing's provider calls; retries, breakers and fallback are ADR-030. All the details are in `docs/API_DOCUMENTATION.md`.

Errors when no candidate serves the request (after retries and fallback):

| Upstream | Client gets |
| --- | --- |
| 400, 422 | 400 `upstream_invalid_request` with the upstream's structured `error.message`, sanitized (secrets such as `Bearer …`, `sk-…`, `gsk_…`, `gk_…`, `AIza…` and the configured provider key become `[redacted]`; truncated to 500 characters). Without a structured message: `The upstream provider rejected the request.` |
| 401, 403 | 502 `upstream_auth_error` |
| 404 | 502 `upstream_model_not_found` |
| 429 | 503 `upstream_rate_limited` (`retry-after` forwarded) |
| 5xx, network error, bad body | 502 `upstream_error` |
| every candidate skipped by an open breaker | 503 `all_providers_unavailable` (`retry-after: 1`) |
| timeout | 504 `upstream_timeout` |

Streams: every upstream data event is JSON-parsed and classified (content, usage-only, error); a non-JSON event is an upstream failure. Status and headers are written only when the first client-visible event is ready (a dropped usage-only chunk or a heartbeat does not commit the response), so the errors above are ordinary JSON responses, including an error event or garbage as the first event (502). Comment and `id`/`retry`-only blocks (heartbeats) are forwarded once the response has started and dropped before. The upstream's end-of-stream is flushed through the same path, so a final CR-terminated `[DONE]` is not lost. After the first byte, if the upstream fails (idle timeout, garbage, ends without `[DONE]`) the client gets `data: {"error":{…,"code":"upstream_stream_error"}}` and the stream closes without `[DONE]`. An in-band upstream error event is never forwarded; it is replaced by `{"error":{"message":"The upstream provider reported an error.","type":"api_error","param":null,"code":"upstream_stream_error"}}`, again without `[DONE]`. If the client disconnects, the upstream request is aborted immediately.

Upstream failures are logged as metadata only (`provider`, `upstream_status`, `upstream_kind`, `upstream_type`, `upstream_code`, `upstream_message_length`); never the message or body. `ApiError`s are logged as `{ status, code, type }`.

Each request, including rejected ones, logs one `chat completed` line: `provider`, `model`, `upstream_model` (null if unresolved), `stream`, `status` (`ok`, `upstream_error`, `client_aborted`, `timeout`, `rejected`), `http_status`, `input_tokens`, `output_tokens`, `ttft_ms` (when the first content write is issued), `latency_ms`, `upstream_ms` (time actually waiting on the upstream: until headers plus upstream reads), `downstream_wait_ms` (time waiting for the client to drain), `overhead_ms` (`latency − upstream − downstream_wait`, ≥ 0). Validation failures (400) and unknown models (404) have `status: "rejected"`, the real `http_status`, and null provider/model/tokens/`upstream_ms`/`downstream_wait_ms`. It never contains prompts, completions or keys.

## Endpoints

| Endpoint       | Behaviour                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz` | Liveness. Always `200 {"status":"ok"}`; never checks dependencies.                                                                                                   |
| `GET /readyz`  | Readiness. `200 {"status":"ready","checks":{"postgres":"ok","redis":"ok\|degraded\|disabled"}}` when all registered checks pass (Redis is informational and never fails the probe); `503 {"status":"not_ready","checks":{…}}` if any fails or times out; `503 {"status":"draining"}` during shutdown. |

Both send `cache-control: no-store`. Dependencies register checks with `app.readiness.register(name, (signal) => Promise<void>)`.

## Errors

Every error uses the OpenAI shape:

```json
{ "error": { "message": "…", "type": "invalid_request_error", "param": null, "code": "not_found" } }
```

| Case                       | Status | type / code                                                |
| -------------------------- | ------ | ---------------------------------------------------------- |
| Unknown route              | 404    | `invalid_request_error` / `not_found`                      |
| Malformed JSON             | 400    | `invalid_request_error` / `invalid_json`                   |
| Body over the limit        | 413    | `invalid_request_error` / `request_too_large`              |
| Unsupported content type   | 415    | `invalid_request_error` / `unsupported_media_type`         |
| `ApiError` thrown          | as set | defaults by status (401 → `authentication_error` / `invalid_api_key`, 429 → `rate_limit_error`, 5xx → `api_error`) |
| Other error with a `statusCode` | same, if 400–599 | out-of-range statuses become 500 |
| Anything else              | 500    | `api_error` / `internal_error`, message `Internal error. Request id: <id>.` |
| Invalid URL and other Fastify framework errors | 400 | OpenAI shape plus `x-request-id` |
| API request while draining | 503    | `api_error` / `service_unavailable`, `connection: close` (probes exempt) |

Only Fastify's JSON parser errors (`FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_CTP_EMPTY_JSON_BODY`) map to `invalid_json`; a `SyntaxError` thrown by a handler is a 500. Fastify's internal codes never reach clients: a malformed URL is `invalid_url`, any other framework 4xx is `invalid_request`.

**5xx messages are sanitized.** Every 5xx keeps its status and code but the message is generic: `Internal error. Request id: <id>.` (500 and other 5xx) or `Upstream unavailable. Request id: <id>.` (502/503/504). The original error is logged with the request id. To show a message that is known to be safe, throw `new ApiError(status, message, { expose: true })`.

**Forwarded headers.** If the error carries `headers` (an `ApiError` option or a Fastify-style `err.headers`), only these are sent: `retry-after`, `www-authenticate`, `x-ratelimit-{limit,remaining,reset}-requests` and `x-ratelimit-{limit,remaining,reset}-tokens`.

**Probe exemption.** `/healthz` and `/readyz` return plain `{ "status": … }` bodies, not the OpenAI envelope, on purpose: they are for the platform's probes, not part of the OpenAI API. They are also served while draining.

## Request id

An incoming `x-request-id` is used if it matches `^[A-Za-z0-9._-]{1,128}$`; otherwise a UUID is generated. The id is returned in the `x-request-id` header on every response (including errors and 404s) and logged as `request_id`.

## Logging

pino JSON. `authorization` and `x-api-key` headers are redacted. Request headers are only logged at `debug`/`trace`.

## Shutdown

On `SIGTERM`/`SIGINT` the gateway logs, marks itself draining (`/readyz` → 503 so load balancers stop routing; any other request gets an OpenAI-shaped 503 `service_unavailable` with `connection: close`), then closes the server: it stops accepting connections and waits for in-flight requests. Exit code 0 on a clean close. If that takes longer than `SHUTDOWN_TIMEOUT_MS`, or a second signal arrives, it exits with 1. `unhandledRejection` and `uncaughtException` are logged as fatal and exit 1.
