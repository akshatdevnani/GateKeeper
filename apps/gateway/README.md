# @gatekeeper/gateway

Fastify server for the Gatekeeper gateway: config, logging, request ids, OpenAI-shaped errors, health/readiness, graceful shutdown, and the chat passthrough (`/v1/models`, `/v1/chat/completions`). Auth, limits, guardrails and caching are added on top in later steps.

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
| `ADMIN_TOKEN`                | –           | Min 32 chars. Enables `/admin/*`; unset = those routes return 404 |
| `AUTH_CACHE_TTL_MS`          | `30000`     | Cache of valid API keys (also the revocation lag on other replicas) |
| `AUTH_NEGATIVE_CACHE_TTL_MS` | `5000`      | Cache of unknown/revoked keys                            |
| `AUTH_CACHE_MAX_ENTRIES`     | `10000`     | Positive cache size (negative cache is fixed at 1000)    |

Empty values are treated as unset.

### Providers

A provider is enabled only when its required setting is present (empty strings count as unset); URLs must be `http(s)`. Models are exposed with a provider prefix: `mock/mock-small`, `groq/openai/gpt-oss-20b`, `ollama/llama3.2`.

| Variable | Default | Notes |
| --- | --- | --- |
| `MOCK_BASE_URL` | – | Enables `mock`, e.g. `http://127.0.0.1:4010/v1` |
| `MOCK_API_KEY` | – | Bearer token for the mock, if it requires one |
| `MOCK_MODELS` | `mock-small,mock-large` | Comma-separated |
| `GROQ_API_KEY` | – | Enables `groq` |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | |
| `GROQ_MODELS` | `openai/gpt-oss-20b,openai/gpt-oss-120b` | |
| `OLLAMA_BASE_URL` | – | Enables `ollama`, e.g. `http://127.0.0.1:11434/v1` |
| `OLLAMA_MODELS` | `llama3.2` | |
| `UPSTREAM_HEADERS_TIMEOUT_MS` | `30000` | Until upstream response headers; 1–2147483647 |
| `UPSTREAM_IDLE_TIMEOUT_MS` | `60000` | Streams: max silence between upstream chunks |
| `UPSTREAM_TOTAL_TIMEOUT_MS` | `120000` | Non-stream: the whole call including the body |

`pnpm dev` / `pnpm start` load `../../.env` (the repo root) if it exists (`node --env-file-if-exists`).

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

`GET /v1/models` returns the OpenAI list shape for enabled models only.

`POST /v1/chat/completions` (stream and non-stream) forwards the body unchanged except `model` (public id → upstream id) and, for streams, `stream_options.include_usage = true` so token counts are always known. If the client did not ask for usage, the usage-only chunk is not forwarded. Only `model`, `messages` (non-empty, each with a `role`), `stream`, `stream_options` and `n` (must be 1) are validated; invalid input is a `400` with `param` set to the field path, an unknown model is `404 model_not_found`. Responses carry `x-request-id` and `x-gatekeeper-provider`.

Errors before the first byte:

| Upstream | Client gets |
| --- | --- |
| 400, 422 | 400 `upstream_invalid_request` with the upstream's structured `error.message`, sanitized (secrets such as `Bearer …`, `sk-…`, `gsk_…`, `gk_…`, `AIza…` and the configured provider key become `[redacted]`; truncated to 500 characters). Without a structured message: `The upstream provider rejected the request.` |
| 401, 403 | 502 `upstream_auth_error` |
| 404 | 502 `upstream_model_not_found` |
| 429 | 503 `upstream_rate_limited` (`retry-after` forwarded) |
| 5xx, network error, bad body | 502 `upstream_error` |
| timeout | 504 `upstream_timeout` |

Streams: every upstream data event is JSON-parsed and classified (content, usage-only, error); a non-JSON event is an upstream failure. Status and headers are written only when the first client-visible event is ready (a dropped usage-only chunk or a heartbeat does not commit the response), so the errors above are ordinary JSON responses, including an error event or garbage as the first event (502). Comment and `id`/`retry`-only blocks (heartbeats) are forwarded once the response has started and dropped before. The upstream's end-of-stream is flushed through the same path, so a final CR-terminated `[DONE]` is not lost. After the first byte, if the upstream fails (idle timeout, garbage, ends without `[DONE]`) the client gets `data: {"error":{…,"code":"upstream_stream_error"}}` and the stream closes without `[DONE]`. An in-band upstream error event is never forwarded; it is replaced by `{"error":{"message":"The upstream provider reported an error.","type":"api_error","param":null,"code":"upstream_stream_error"}}`, again without `[DONE]`. If the client disconnects, the upstream request is aborted immediately.

Upstream failures are logged as metadata only (`provider`, `upstream_status`, `upstream_kind`, `upstream_type`, `upstream_code`, `upstream_message_length`); never the message or body. `ApiError`s are logged as `{ status, code, type }`.

Each request, including rejected ones, logs one `chat completed` line: `provider`, `model`, `upstream_model` (null if unresolved), `stream`, `status` (`ok`, `upstream_error`, `client_aborted`, `timeout`, `rejected`), `http_status`, `input_tokens`, `output_tokens`, `ttft_ms` (when the first content write is issued), `latency_ms`, `upstream_ms` (time actually waiting on the upstream: until headers plus upstream reads), `downstream_wait_ms` (time waiting for the client to drain), `overhead_ms` (`latency − upstream − downstream_wait`, ≥ 0). Validation failures (400) and unknown models (404) have `status: "rejected"`, the real `http_status`, and null provider/model/tokens/`upstream_ms`/`downstream_wait_ms`. It never contains prompts, completions or keys.

## Endpoints

| Endpoint       | Behaviour                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz` | Liveness. Always `200 {"status":"ok"}`; never checks dependencies.                                                                                                   |
| `GET /readyz`  | Readiness. `200 {"status":"ready","checks":{…}}` when all registered checks pass (none by default); `503 {"status":"not_ready","checks":{…}}` if any fails or times out; `503 {"status":"draining"}` during shutdown. |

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
