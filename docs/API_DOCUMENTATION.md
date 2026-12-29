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
| POST | `/v1/chat/completions` | Chat; `stream: true` returns SSE ending with `data: [DONE]`. **Implemented:** models are prefixed by provider (`mock/mock-small`, `groq/openai/gpt-oss-20b`, `gemini/gemini-3.1-flash-lite`, `anthropic/claude-haiku-5-5`, `ollama/llama3.2`) or are an alias (`gk/cheap`, `gk/fast`, `gk/smart`, see [ADR-031](DESIGN_DECISIONS.md)); routing, retries and fallback apply (ADR-030); the body is forwarded to OpenAI-compatible providers unchanged except `model`, `max_tokens` and `stream_options.include_usage`; the usage-only chunk is dropped unless the client asked for it; the response `model` field is the provider's model name (the public id served is in `x-gatekeeper-model`). Anthropic models are translated (ADR-029) |
| POST | `/v1/embeddings` | **Implemented (ADR-032):** OpenAI-shaped request (`model`, `input` string / string array / token array(s), `encoding_format`, `dimensions`) and response. Embedding models only (`mock/mock-embed`, `gemini/gemini-embedding-001`, `ollama/nomic-embed-text`); no routing, no cross-model fallback; Gemini defaults to 768 dimensions; metered, not cached |
| GET | `/v1/models` | **Implemented:** the three aliases (`owned_by: gatekeeper`, listed only when a chat model exists) followed by the prefixed models of the configured providers, chat and embedding. The list is not filtered by plan; a tier the plan doesn't allow gets `403 model_not_allowed` at request time |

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
| `x-gatekeeper-fault` | Fault injection for demos; honoured **only** for `debug_trace` keys (planned, Week 4) |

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
| `server-timing` | Gateway vs upstream time (planned, Week 4) |
| `x-gatekeeper-trace` | `debug_trace` keys only: JSON list of `{stage, decision, ms}` (planned, Week 4) |

## Operational
| Method | Path | Description |
|---|---|---|
| GET | `/healthz` | Liveness: the process is up. Always `200 {"status":"ok"}` (implemented) |
| GET | `/readyz` | Readiness. `200 {"status":"ready","checks":{"postgres":"ok","redis":"ok"}}`, `503 {"status":"not_ready","checks":{…}}` or `503 {"status":"draining"}` (implemented; the `postgres` check runs `SELECT 1`; `redis` is `ok`, `degraded` or `disabled` and is informational: it never makes the probe fail, ADR-033) |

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
**Implemented (Step 5)** except `/admin/usage*` (later step). Enabled only when `ADMIN_TOKEN` (≥ 32 chars) is set; otherwise every `/admin/*` path returns the normal `404 not_found`. Auth: `Authorization: Bearer <ADMIN_TOKEN>` (constant-time compare; wrong or missing → `401 invalid_api_key` + `www-authenticate: Bearer`). The dashboard's GitHub OAuth session comes later. Ids must be UUIDs (else `400 invalid_request_body`); bodies are strict (unknown fields → 400). Responses carry `cache-control: no-store` and never include `key_hash`. Money is `monthly_budget_micros`, an integer (micro-dollars, `0..2^53-1`). `debug_trace` keys require a `demo` or `internal` tenant plan.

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
| GET | `/admin/usage` | `?tenant&from&to&group_by=day\|model\|provider` |
| GET | `/admin/usage/summary` | p50/p95, cache hit %, $ saved, error rate, fallbacks |

## Auth (dashboard)
| Method | Path | Description |
|---|---|---|
| GET | `/auth/github/login` | Start OAuth |
| GET | `/auth/github/callback` | Finish OAuth; allowlist check against `ADMIN_GITHUB_LOGINS`; set session cookie |
| POST | `/auth/logout` | Clear session |

The dashboard reaches these through a Vercel rewrite (`/api/*` → gateway), so cookies are first-party.

## Public
| Method | Path | Description |
|---|---|---|
| GET | `/public/demo/usage` | Read-only aggregates for the demo tenant (cached 30 s) |
| POST | `/playground/chat` | Verifies Turnstile, applies per-IP limit, attaches the demo key server-side |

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
| `SEMCACHE_THRESHOLD` | 0.92 | Minimum cosine similarity for a semantic hit (ADR-041) |
| `SEMCACHE_EMBED_TIMEOUT_MS` | 1000 | Embedding budget per lookup; slower = skip the lookup. Eligible misses can add up to this much latency |
| `SEMCACHE_LOOKUP_TIMEOUT_MS` | 100 | pgvector lookup deadline |
| `SEMCACHE_TTL_S` | 604800 | Semantic row lifetime (7 days) |
| `PII_MASKING` | `on` | `on` or `off` |
| `INJECTION_THRESHOLD` | 0.8 | Score (0..1) at or above which `INJECTION_ACTION` applies |
| `INJECTION_ACTION` | `block` | `block` (400) or `log` |
