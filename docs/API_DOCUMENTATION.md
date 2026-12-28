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
| POST | `/v1/chat/completions` | Chat; `stream: true` returns SSE ending with `data: [DONE]`. **Implemented (Step 4):** models are prefixed by provider (`mock/mock-small`, `groq/openai/gpt-oss-20b`, `ollama/llama3.2`); the body is forwarded unchanged except `model` and `stream_options.include_usage`; the usage-only chunk is dropped unless the client asked for it; the response `model` field is the provider's model name |
| POST | `/v1/embeddings` | Embeddings passthrough with metering (not cached) |
| GET | `/v1/models` | Aliases (`gk/cheap`, `gk/fast`, `gk/smart`) and concrete models the key's plan allows. **Implemented (Step 4):** lists the prefixed models of the configured providers (no aliases or plans yet) |

**Behaviour differences from OpenAI** (deliberate, documented):
- If `max_tokens` is omitted, the gateway sets it to the plan's default cap.
- `n > 1` is rejected with `400`.

### Request headers
| Header | Effect |
|---|---|
| `x-request-id` | Used if it matches `[A-Za-z0-9._-]{1,128}`, otherwise a UUID is generated |
| `x-gatekeeper-cache: no-store` | Bypass read and write of both caches |
| `x-gatekeeper-fault` | Fault injection for demos; honoured **only** for `debug_trace` keys |

### Response headers
| Header | Value |
|---|---|
| `x-request-id` | Request id |
| `x-gatekeeper-cache` | `hit` · `semantic` · `miss` · `bypass` |
| `x-gatekeeper-provider` | Provider that served the response |
| `server-timing` | Gateway vs upstream time (non-stream) |
| `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests` | Rate-limit state |
| `retry-after` | On `429` |
| `x-gatekeeper-trace` | `debug_trace` keys only: JSON list of `{stage, decision, ms}` |

## Operational
| Method | Path | Description |
|---|---|---|
| GET | `/healthz` | Liveness: the process is up. Always `200 {"status":"ok"}` (implemented) |
| GET | `/readyz` | Readiness. `200 {"status":"ready","checks":{"postgres":"ok"}}`, `503 {"status":"not_ready","checks":{…}}` or `503 {"status":"draining"}` (implemented; the `postgres` check runs `SELECT 1`; Redis checks come later) |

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
| 429 | `rate_limit_error` | (with `retry-after`) |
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
| Missing/invalid/revoked key | 401 | `invalid_request_error` | `invalid_api_key` |
| Model not allowed for plan | 403 | `permission_denied` | `model_not_allowed` |
| Invalid body | 400 | `invalid_request_error` | `invalid_body` |
| Injection / policy block | 400 | `invalid_request_error` | `policy_violation` |
| Rate limit | 429 | `rate_limit_error` | `rate_limit_exceeded` |
| Budget exhausted | 429 | `insufficient_quota` | `budget_exceeded` |
| All providers failed | 502 | `api_error` | `upstream_error` |
| All breakers open | 503 | `api_error` | `upstream_unavailable` |
| Overall deadline exceeded | 504 | `api_error` | `upstream_timeout` |

Mid-stream failures (after the first byte) are sent as an SSE error event, after which the stream is closed.

### Implemented so far (Step 4, single provider, no retries/fallback yet)
| Situation | HTTP | code |
|---|---|---|
| Body fails the shallow schema (`param` = field path) or `n ≠ 1` | 400 | `invalid_request_body` |
| Unknown or disabled model | 404 | `model_not_found` |
| Provider rejected the request (400/422) | 400 | `upstream_invalid_request`: the provider's structured message, redacted and truncated to 500 characters, or a generic message |
| Provider auth failure (401/403), i.e. *our* provider key | 502 | `upstream_auth_error` |
| Provider says the model doesn't exist | 502 | `upstream_model_not_found` |
| Provider rate-limited us (429) | 503 | `upstream_rate_limited`, with `retry-after` forwarded |
| Provider 5xx, network error, invalid stream | 502 | `upstream_error` |
| Provider timeout (headers 30 s / idle between events 60 s / total non-stream 120 s) | 504 | `upstream_timeout` |
| After the first byte | SSE event | `upstream_stream_error`; no `[DONE]` follows. Upstream in-band error events are replaced by this gateway event, never forwarded verbatim |

Raw provider error bodies are never returned or logged.
