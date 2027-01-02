# API documentation

> Status: design. Request/response examples will be added as each endpoint is implemented and tested.

Base URL: `https://<host>` (local: `http://localhost:<port>`). All bodies are JSON unless streaming.

## Tenant API (OpenAI-compatible)
Auth: `Authorization: Bearer gk_…` (**implemented, Step 5**; scheme is case-insensitive; applies to every `/v1/*` route including `/v1/models`; `/healthz`, `/readyz` and `/admin/*` do not use it).

Authentication failures (all carry `www-authenticate: Bearer`):
```json
{ "error": { "message": "You didn't provide an API key. Send it as `Authorization: Bearer gk_…`.", "type": "authentication_error", "param": null, "code": "invalid_api_key" } }
```
A malformed, unknown, revoked or disabled-tenant key all return the identical `401` body `"Invalid API key provided."`, so the response doesn't reveal which case it was. A missing header has the same status, code and challenge (`invalid_api_key`, `www-authenticate: Bearer`); only its message differs ("You didn't provide an API key…"), which reveals nothing about any key. If Postgres is unreachable and the key isn't cached: `503 {"error":{"message":"…","type":"api_error","param":null,"code":"service_unavailable"}}`. Cached keys keep working during a DB outage.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/chat/completions` | Chat; `stream: true` returns SSE ending with `data: [DONE]`. **Implemented:** models are prefixed by provider (`mock/mock-small`, `groq/openai/gpt-oss-20b`, `gemini/gemini-3.1-flash-lite`, `anthropic/claude-haiku-5-5`, `ollama/llama3.2`) or are an alias (`gk/cheap`, `gk/fast`, `gk/smart`, `gk/auto`, see [ADR-031](DESIGN_DECISIONS.md) and [ADR-042](DESIGN_DECISIONS.md); `gk/auto` scores the prompt and picks the large tier for complex ones, the small tier otherwise, with the other tier as fallback); routing, retries and fallback apply (ADR-030); the body is forwarded to OpenAI-compatible providers unchanged except `model`, `max_tokens` and `stream_options.include_usage`; the usage-only chunk is dropped unless the client asked for it; the response `model` field is the provider's model name (the public id served is in `x-gatekeeper-model`). Anthropic models are translated (ADR-029) |
| POST | `/v1/embeddings` | **Implemented (ADR-032):** OpenAI-shaped request (`model`, `input` string / string array / token array(s), `encoding_format`, `dimensions`) and response. Embedding models only (`mock/mock-embed`, `gemini/gemini-embedding-001`, `ollama/nomic-embed-text`); no routing, no cross-model fallback; Gemini defaults to 768 dimensions; metered, not cached |
| GET | `/v1/models` | **Implemented:** the four aliases (`owned_by: gatekeeper`, listed only when a chat model exists) followed by the prefixed models of the configured providers, chat and embedding. The list is not filtered by plan; a tier the plan doesn't allow gets `403 model_not_allowed` at request time |

**Behaviour differences from OpenAI** (deliberate, documented):
- If `max_tokens` is omitted, the gateway sets it to the plan's default cap (free 1024, demo 512, pro 2048, internal 4096). `max_completion_tokens` takes precedence over `max_tokens`. A value above the plan's maximum (4096 / 1024 / 16384 / 32768) is `400 invalid_request_body` with `param: max_tokens`.
- `n > 1` is rejected with `400`.
- For Anthropic models some parameters are dropped (`logprobs`, `presence_penalty`, `frequency_penalty`, `logit_bias`, `seed`, `response_format`, …; full list in ADR-029).
- An explicit model can be served by a same-tier model on another provider if its provider fails. Send `x-gatekeeper-fallback: off` to disable that.

### Request headers
| Header | Effect |
|---|---|
| `x-request-id` | Used if it matches `[A-Za-z0-9._-]{1,128}`, otherwise a UUID is generated |
| `x-gatekeeper-fallback: off` | **Implemented.** Pin the request to the requested model; no substitute models (retries still apply) |
| `x-gatekeeper-cache: no-store` | **Implemented (Week 3).** Bypass read and write of both caches; the response carries `x-gatekeeper-cache: bypass` |
| `x-gatekeeper-fault: provider_down` | **Implemented (Week 4, ADR-043).** Fault injection for demos; honoured **only** for `debug_trace` keys (ignored for every other key, never forwarded upstream). The first candidate fails with a synthetic 503 **without calling the provider** and without touching its circuit breaker; the request falls back to the next candidate. Trace outcome `simulated_503`, usage `fallback = true` |

### Response headers
| Header | Value |
|---|---|
| `x-request-id` | Request id |
| `x-gatekeeper-provider` | Provider that served the response (chat, embeddings) |
| `x-gatekeeper-model` | Public model id that served the response, e.g. `groq/openai/gpt-oss-20b`; differs from the requested model on fallback and for aliases |
| `x-ratelimit-limit-requests` | The key's `rpm` (success and `429`, stream and non-stream) |
| `x-ratelimit-remaining-requests` | Whole tokens left in the bucket (≥ 0) |
| `x-ratelimit-reset-requests` | Time until the bucket is full again, seconds with up to 3 decimals, e.g. `1.5s` |
| `retry-after` | Integer seconds (≥ 1) on `429`; also `1` on `503 all_providers_unavailable` and forwarded on `503 upstream_rate_limited` |
| `x-gatekeeper-cache` | **Implemented (Week 3).** On every chat response, including errors after admission: `hit` (exact cache), `semantic` (semantic cache), `miss` (cache consulted, nothing usable found), `bypass` (not consulted: ineligible request, `no-store`, tenant flag off, Redis degraded, 400 policy block). On a hit, `x-gatekeeper-provider` and `x-gatekeeper-model` name the entry's original provider and model. Not set on `429` or other pre-admission errors |
| `server-timing` | **Implemented (Week 4, ADR-043).** On every chat response, for any key: `gw;dur=<ms>` (total minus upstream) and `upstream;dur=<ms>` when a provider was called, e.g. `gw;dur=3.10, upstream;dur=212.40`. For streams the header goes out with the first byte, so the values are measured up to the commit and carry `desc="to-commit"`. Policy blocks and `429`s have no `upstream` entry |
| `x-gatekeeper-trace` | **Implemented (Week 4, ADR-043).** `debug_trace` keys only (absent for every other key): a compact JSON array of pipeline stages, at most 4 KB, ASCII only (non-ASCII escaped as `\uXXXX`); see below |

#### `x-gatekeeper-trace`
Array of `{ "s": stage, "ms": number, "d": details }`, in pipeline order. Stages and details (the exact types are `apps/gateway/src/trace.ts`):
| `s` | `d` |
|---|---|
| `auth` | `{ tenant (first 8 chars of the id), plan, key (prefix) }` |
| `limits` | allowed: `{ allowed: true, remaining, reserved_micros }`; refused: `{ allowed: false, code, retry_after_s }` |
| `guardrails` | `{ pii: {TYPE: count}, injection: {score, rules[]}, blocked, masked_preview }`; `masked_preview` is the **masked** last user message, first 300 characters, and exists only in this header (never logged or stored) |
| `cache` | `{ exact: hit\|miss\|bypass, semantic: hit\|miss\|bypass\|skipped, reason?, similarity?, threshold? }`. `reason` explains a non-hit: `below_threshold`, `no_entry`, `embed_failed` (incl. timeout), `lookup_failed`, `exact_hit` (semantic not consulted), `pii`, `unavailable`, `tenant_disabled`, `not_eligible`, `no_store`, `unusable_hit` (ADR-047), plus the judge reasons `verifier_rejected`, `verifier_failed`, `unverifiable` (row without `prompt_text`), `no_verifier` (ADR-048). `verifier` (`same|different|error`) and `verifier_ms` appear when the judge ran. `similarity` (4 dp) and `threshold` appear on a semantic hit, on `below_threshold` and on the verifier reasons, where `similarity` is the nearest stored row. Example: `{"exact":"miss","semantic":"miss","reason":"below_threshold","similarity":0.8634,"threshold":0.95}`; a judged hit: `{"exact":"miss","semantic":"hit","similarity":0.9927,"threshold":0.95,"verifier":"same","verifier_ms":189}` |
| `route` | `{ requested, needs, auto?: {score, tier, reasons[]}, candidates[] }`; `auto` only for `gk/auto` |
| `provider` | `{ attempts: [{ model, outcome, ms }], fallback }`; `ms` is the time to the first client-visible byte for streams, to the full body otherwise; outcomes: `ok`, `simulated_503`, `skipped_circuit_open`, `http_<status>`, `timeout`, `network`, `aborted` |
| `output` | `{ restored, leaks, format: ok\|violation\|none }`; absent on streams (the header is sent at commit) |
| `truncated` | `{ dropped }`: the tail was cut to fit 4 KB |

Error responses after authentication carry the trace too (400 policy block with the injection score, 429 with the limiter's reason, 502). Example:
```
x-gatekeeper-trace: [{"s":"auth","ms":0.4,"d":{"tenant":"3f2a9c1e","plan":"demo","key":"gk_AbCdE"}},{"s":"cache","ms":42,"d":{"exact":"miss","semantic":"hit","similarity":0.9927,"threshold":0.98}}, …]
```

## Operational
| Method | Path | Description |
|---|---|---|
| GET | `/healthz` | Liveness: the process is up. Always `200 {"status":"ok"}` (implemented) |
| GET | `/readyz` | Readiness. `200 {"status":"ready","checks":{"postgres":"ok","redis":"ok"}}`, `503 {"status":"not_ready","checks":{…}}` or `503 {"status":"draining"}` (implemented; the `postgres` check runs `SELECT 1`; `redis` is `ok`, `degraded` or `disabled` and is informational: it never makes the probe fail, ADR-033) |
| GET | `/api/health/providers` | **Implemented (Week 4).** Public, no secrets, `cache-control: no-store`. This replica's view only (breakers and the latency EWMA are per replica, ADR-013), so the body names the replica: `{"replica":"3fa9c1d2","providers":[{"id":"groq","state":"closed\|open\|half_open","recentFailures":0,"reopensInMs":12000}],"models":[{"id":"groq/openai/gpt-oss-20b","ttfbEwmaMs":212.4}]}`. Every catalogue provider is listed (`closed` until it has a breaker); `reopensInMs` only while `open`; `models` lists models with an observed time to first byte |

Probe bodies are deliberately not OpenAI-shaped (ADR-022). During shutdown, API requests get `503 service_unavailable` with `connection: close`.

## Errors (implemented)
Every non-probe error is `{ "error": { "message", "type", "param", "code" } }` with `x-request-id`.
| Status | `type` | Example `code` |
|---|---|---|
| 400 | `invalid_request_error` | `invalid_json`, `invalid_url`, `invalid_request` |
| 401 | `authentication_error` | `invalid_api_key` (with `www-authenticate: Bearer`) |
| 404 | `invalid_request_error` | `not_found` |
| 413 | `invalid_request_error` | `request_too_large` |
| 415 | `invalid_request_error` | `unsupported_media_type` |
| 429 | `rate_limit_error` / `insufficient_quota` | `rate_limit_exceeded` / `budget_exceeded` (with `retry-after`, see below) |
| 5xx | `api_error` | `internal_error`, `service_unavailable`; message is generic + request id, never internal details |

## Admin API
**Implemented (Step 5)** except `/admin/usage*` (superseded by the stats API below). Reachable at `/admin/*` (scripts) and, identically, at `/api/admin/*` (the dashboard, through Vercel's `/api` rewrite). Enabled when `ADMIN_TOKEN` (≥ 32 chars) is set **or** dashboard login is configured (ADR-044); with neither, every `/admin/*` path returns the normal `404 not_found`. Auth: `Authorization: Bearer <ADMIN_TOKEN>` (constant-time compare; a wrong or malformed header → `401 invalid_api_key` + `www-authenticate: Bearer`) **or** a valid `gk_session` cookie. Mutations with a session cookie also need `content-type: application/json` (`415` otherwise) and, if an `Origin` header is sent, it must be the dashboard's origin (`403 origin_not_allowed`). In production `ADMIN_TOKEN` is unset, so only the session path exists. Ids must be UUIDs (else `400 invalid_request_body`); bodies are strict (unknown fields → 400). Responses carry `cache-control: no-store` and never include `key_hash`. Money is `monthly_budget_micros`, an integer (micro-dollars, `0..2^53-1`). `debug_trace` keys require a `demo` or `internal` tenant plan.

```
POST /admin/tenants  {"name":"acme","plan":"pro","monthly_budget_micros":5000000}
201  {"id":"…","name":"acme","plan":"pro","monthly_budget_micros":5000000,"prompt_logging":false,"cache_exact":true,"cache_semantic":true,"created_at":"…","disabled_at":null}

POST /admin/tenants/:id/keys  {"name":"ci","rpm":60,"burst":10}
201  {"id":"…","key":"gk_…","prefix":"gk_AbCdE","tenant_id":"…","name":"ci","rpm":60,"burst":10,"debug_trace":false,"revoked_at":null,"last_used_at":null,"created_at":"…"}
     (`key` is returned ONCE, here only)

POST /admin/keys/:id/revoke  → 200 key metadata with revoked_at (idempotent; keeps the first timestamp)
```
Lists (`GET /admin/tenants`, `GET /admin/tenants/:id/keys`) return `{"object":"list","data":[…]}`. `GET /admin/tenants/:id` is `404 not_found` if missing; `PATCH` accepts any of `plan`, `monthly_budget_micros`, the flags and `disabled` (empty body → 400). Revocation is immediate on the replica that handled it and takes up to 30 s on others (ADR-015).

| Method | Path | Description |
|---|---|---|
| POST | `/admin/tenants` | Create tenant |
| GET | `/admin/tenants` | List tenants |
| PATCH | `/admin/tenants/:id` | Update plan, budget, cache flags, prompt logging |
| POST | `/admin/tenants/:id/keys` | Create key; the full key is returned **once** |
| GET | `/admin/tenants/:id/keys` | List keys (prefix only) |
| POST | `/admin/keys/:id/revoke` | Revoke key |

Usage, spend and savings are served by the stats API below (the planned `/admin/usage*` routes were not built).

## Auth (dashboard) — implemented (Week 4, ADR-044)
Configured by `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ADMIN_GITHUB_LOGINS`, `SESSION_SECRET` (≥ 32 chars) and `DASHBOARD_URL` (all-or-none), or, in local development only, `ADMIN_DEV_LOGIN`. Unconfigured → all of these answer `404 not_found`. Responses carry `cache-control: no-store`.
| Method | Path | Description |
|---|---|---|
| GET | `/api/auth/login` | `302` to GitHub's authorize URL with a random `state` (also set as the signed `gk_oauth_state` cookie, 10 min). With `ADMIN_DEV_LOGIN` it signs that user in and redirects to `DASHBOARD_URL` (or `/`) instead |
| GET | `/api/auth/callback?code&state` | Checks the state cookie (`400 invalid_oauth_state`), exchanges the code and reads the GitHub login (5 s timeouts; `400 oauth_code_rejected`, `502 oauth_upstream_error`), checks the allowlist (`403 login_not_allowed`), sets `gk_session` and redirects to `DASHBOARD_URL` |
| GET | `/api/auth/me` | `200 {"login":"octocat"}` or `401 not_signed_in` |
| POST | `/api/auth/logout` | `200 {"ok":true}`; clears the cookie. Origin check as for admin mutations |

`gk_session`: signed (HMAC-SHA256), `HttpOnly; SameSite=Lax; Path=/; Max-Age=28800` (+ `Secure` in production). Stateless: rotating `SESSION_SECRET` logs everyone out. The dashboard reaches these through a Vercel rewrite (`/api/*` → gateway), so cookies are first-party.

## Stats and request log — implemented (Week 4, ADR-045)
`GET /api/stats/*` and `GET /api/usage` need the admin token or a session (`401` otherwise; `404` when no admin access is configured). Common query: `from`, `to` (ISO 8601; default the last 7 days; at most 92 days, else `400`), optional `tenant` (uuid). Money fields (`spend_micros`, `saved_micros`, `cost_micros`) are integer micro-dollars serialised as **strings** (BIGINT-safe). All responses are `cache-control: no-store`. No prompt or completion text is ever returned.

| Path | Extra query | Response |
|---|---|---|
| `/api/stats/overview` | | `{ requests, errors, spend_micros, saved_micros, cache: {hit, semantic, miss, bypass}, overhead_ms: {p50, p95}, latency_ms: {p50, p95}, fallbacks }`; percentiles are `null` with no data |
| `/api/stats/timeseries` | `bucket=hour\|day` (default `day`) | `{ object: "list", data: [{ t, tenant_id, tenant_name, requests, spend_micros, saved_micros, hit, semantic, miss, bypass, errors, fallbacks }] }`, one row per bucket and tenant (UTC buckets) |
| `/api/stats/models` | | `{ models: [{ model, provider, requests, p50_ms, p95_ms, ttft_p50_ms, spend_micros }], routes: [{ route, model, requests }] }`; latency excludes failed rows and cache hits; `routes` is the requested alias/model → served model matrix |
| `/api/stats/providers` | | `{ providers: [{ provider, requests, errors, error_rate, fallbacks }] }` |
| `/api/usage` | `limit` (1..200, default 50), `before`, `status` (HTTP code, `ok` or `error`), `cache`, `provider` | `{ object: "list", data: [{ ts, request_id, tenant_name, key_prefix, route, model, provider, status, cache, input_tokens, output_tokens, cost_micros, ttft_ms, latency_ms, overhead_ms, fallback, attempts, client_aborted, error_code }], next_before }` |

- **Failure** (`errors`, `status=error`, `error_rate`) = HTTP status ≥ 400, or an `error_code` other than `client_closed_request` (so a stream that failed after the first byte, logged as 200, counts; a client abort does not).
- **`saved_micros`** = the cost cache hits avoided: token counts of `hit`/`semantic` rows at the `model_prices` row in force at `ts`, each row rounded up to whole micros.
- **Pagination:** `next_before` is `"<iso ts>|<id>"` (or `null` on the last page); pass it back verbatim as `before`.

## Public (no login) — implemented (Week 4, ADR-045, ADR-046)
| Method | Path | Description |
|---|---|---|
| GET | `/api/public/stats/overview`, `/timeseries`, `/models` | Same shapes as above, **forced to the demo tenant** (the tenant of `DEMO_API_KEY`; a `tenant` parameter is ignored), no auth, cached 30 s in memory (`cache-control: public, max-age=30`). `404` when the demo key is not configured or not a `demo`-plan `debug_trace` key |
| POST | `/api/playground/session` | Body `{"turnstileToken":"…"}`. Verifies the token with Cloudflare Turnstile (`403 turnstile_failed`, `503 service_unavailable` if Cloudflare is unreachable) and sets the signed `gk_play` cookie (30 min, carrying a random session id): `200 {"ok":true,"expires_in":1800}`. Needs `content-type: application/json` and the dashboard `Origin`; limited to 10 per minute per IP (`429`). In production without `TURNSTILE_SECRET` the playground does not exist (404); outside production the check is skipped with a warning |
| GET | `/api/playground/v1/models` | The normal `/v1/models` list, with the demo key attached server-side |
| POST | `/api/playground/v1/chat/completions` | The normal chat route (stream and non-stream; same pipeline, limits, budget, trace and fault header as `/v1`) with the demo key attached server-side. Needs the `gk_play` cookie (`401 playground_session_required`); limited to `PLAYGROUND_IP_RPM` (default 10) per minute per playground session (`429 rate_limit_exceeded` with `retry-after`). `503 service_unavailable` if the demo key is not a demo-plan `debug_trace` key |

The browser never sees the demo key. The reply headers include `x-gatekeeper-trace` (the demo key has `debug_trace`) and `server-timing`.

## Errors
Shape: `{ "error": { "message": string, "type": string, "code": string } }`

| Situation | HTTP | type | code |
|---|---|---|---|
| Missing/invalid/revoked key | 401 | `authentication_error` | `invalid_api_key` |
| Model not allowed for plan (tier) | 403 | `permission_error` | `model_not_allowed` |
| Invalid body | 400 | `invalid_request_error` | `invalid_request_body` |
| Injection / policy block | 400 | `invalid_request_error` | `policy_violation` |
| Non-stream response does not match `response_format` | 502 | `api_error` | `response_format_violation` |
| Rate limit | 429 | `rate_limit_error` | `rate_limit_exceeded` |
| Budget exhausted | 429 | `insufficient_quota` | `budget_exceeded` |
| All candidates failed | 502 | `api_error` | `upstream_error` |
| All breakers open | 503 | `api_error` | `all_providers_unavailable` |
| Overall deadline exceeded / provider timeout | 504 | `api_error` | `upstream_timeout` |

Mid-stream failures (after the first byte) are sent as an SSE error event, after which the stream is closed.

### Rate-limit and budget `429` (implemented, ADR-033)
```json
{ "error": { "message": "Rate limit reached for requests. Retry in 2 second(s).", "type": "rate_limit_error", "param": null, "code": "rate_limit_exceeded" } }
{ "error": { "message": "The monthly budget for this account is exhausted.", "type": "insufficient_quota", "param": null, "code": "budget_exceeded" } }
```
Both carry `retry-after` (whole seconds, at least 1) and the three `x-ratelimit-*` headers. For a budget `429`, `retry-after` is the time until the next UTC month. A rate-limited request consumes no budget and a budget-denied request consumes no rate-limit token. If the client disconnects during admission the request ends as `499 client_closed_request` (only visible in logs and usage).

### Routing, embeddings and resilience errors (implemented)
| Situation | HTTP | code |
|---|---|---|
| Body fails the shallow schema (`param` = field path), `n ≠ 1`, or `max_tokens` not a positive integer ≤ the plan maximum | 400 | `invalid_request_body` |
| Unknown or disabled model | 404 | `model_not_found` |
| Embedding model on the chat endpoint | 400 | `model_not_chat` |
| Chat model (or Anthropic) on `/v1/embeddings` | 400 | `model_not_embedding` |
| Alias with no allowed model that supports the request (tools, JSON, images) | 400 | `no_capable_model` |
| Model's tier isn't allowed for the plan | 403 | `model_not_allowed` |
| Every candidate skipped by an open breaker | 503 | `all_providers_unavailable`, `retry-after: 1` |
| Provider rejected the request (400/422) | 400 | `upstream_invalid_request`: the provider's structured message, redacted and truncated to 500 characters, or a generic message. Never retried or failed over |
| Provider auth failure (401/403), i.e. *our* provider key | 502 | `upstream_auth_error` (after trying the fallback candidates) |
| Provider says the model doesn't exist | 502 | `upstream_model_not_found` |
| Provider rate-limited us (429) | 503 | `upstream_rate_limited`, with `retry-after` forwarded |
| Provider 5xx, network error, invalid stream, pre-commit buffer over 64 KiB | 502 | `upstream_error` |
| Provider timeout (headers 30 s / idle between events 60 s / total non-stream 120 s) | 504 | `upstream_timeout` |
| Client closed the connection | 499 | `client_closed_request` (usage row only) |
| After the first byte | SSE event | `upstream_stream_error`; no `[DONE]` follows. Upstream in-band error events are replaced by this gateway event, never forwarded verbatim |

Which failures are retried and which fall back is defined in ADR-030. Raw provider error bodies are never returned or logged.

### Caching and guardrails (implemented in Week 3, ADR-034 to ADR-040)

**Cache behaviour.** A request is cached only when it has a `temperature` ≤ `CACHE_MAX_TEMPERATURE` (default 0.2; **no temperature = bypass**), no `tools`/`functions`/`tool_choice`/`function_call`, no `logprobs`/`top_logprobs`, `n` not above 1, and no `x-gatekeeper-cache: no-store` header. Only answers with `finish_reason: stop`, one choice, text content and no tool calls are stored. The semantic cache additionally needs `[system|developer] + one user message` of plain text with no extra message fields (such as `name`) and no PII in the prompt. A hit returns the stored answer (JSON, or an SSE replay with `[DONE]`; a usage chunk only if `stream_options.include_usage` is true), costs $0 (usage row `cost_micros = 0`) and still consumes a rate-limit token. `usage` in a hit reports the original token counts.

**Prompt injection block**: when the score reaches `INJECTION_THRESHOLD` and `INJECTION_ACTION=block`:
```json
HTTP 400
{ "error": { "message": "The request was blocked by a content policy.", "type": "invalid_request_error", "param": null, "code": "policy_violation" } }
```
The message never says which rule matched. The usage row has status `rejected`; logs hold the score and rule ids only.

**`response_format` violation** (non-stream only; the model's output is not valid JSON, or does not match the `json_schema`):
```json
HTTP 502
{ "error": { "message": "The model response did not match the requested response_format.", "type": "api_error", "param": null, "code": "response_format_violation" } }
```
The provider's tokens are still billed and the answer is not cached. No repair or retry is attempted. Streams, schemas over 64 KiB, malformed schemas, refusals and tool calls are not validated.

**PII masking.** Emails, phone numbers, cards (Luhn), Aadhaar (Verhoeff), PAN and secrets in message text are replaced by placeholders such as `<EMAIL_1>` before the provider sees them, and restored in the response (streams included). `PII_MASKING=off` sends raw text and restores nothing. Names, addresses, tool-call arguments and images are not scanned; `/v1/embeddings` input is not masked.

**Configuration** (all optional; see `.env.example`):
| Variable | Default | Meaning |
|---|---|---|
| `CACHE_EXACT_TTL_S` | 86400 | Exact-cache entry lifetime |
| `CACHE_MAX_TEMPERATURE` | 0.2 | Highest cacheable temperature |
| `CACHE_MAX_ENTRY_BYTES` | 65536 | Larger answers are not stored |
| `SEMCACHE_EMBEDDING_MODEL` | `gemini/gemini-embedding-001` when configured; compose uses `mock/mock-embed` | Public id of the embedding model; none = semantic cache off |
| `SEMCACHE_THRESHOLD` | 0.95 | Minimum cosine similarity for a semantic *candidate*; the judge then decides (ADR-048; was 0.98 in ADR-047, 0.92 in ADR-041) |
| `SEMCACHE_VERIFIER_MODEL` | `groq/qwen/qwen3.8-27b` when Groq is configured | Public model id of the judge that confirms a candidate (ADR-048). Unresolved: every candidate is a miss (`no_verifier`). Local/tests: e.g. `mock/mock-small` |
| `SEMCACHE_VERIFIER_TIMEOUT_MS` | 1500 | Judge budget (measured p50 149 ms, p95 362 ms); a timeout is a miss (`verifier_failed`) |
| `SEMCACHE_VERIFIER_REASONING_EFFORT` | `none` for the default model, else unset | Sent as `reasoning_effort` to the judge (gpt-oss models need `low`) |
| `GEMINI_NATIVE_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | Native Gemini `embedContent` base for the semantic cache's `gemini/*` embedder (task type `SEMANTIC_SIMILARITY`, ADR-047) |
| `SEMCACHE_EMBED_TIMEOUT_MS` | 1000 | Embedding budget per lookup; slower = skip the lookup. Eligible misses can add up to this much latency |
| `SEMCACHE_LOOKUP_TIMEOUT_MS` | 100 | pgvector lookup deadline |
| `SEMCACHE_TTL_S` | 604800 | Semantic row lifetime (7 days) |
| `PII_MASKING` | `on` | `on` or `off` |
| `INJECTION_THRESHOLD` | 0.8 | Score (0..1) at or above which `INJECTION_ACTION` applies |
| `INJECTION_ACTION` | `block` | `block` (400) or `log` |
