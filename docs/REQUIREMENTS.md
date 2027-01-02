# Requirements

## 1. Problem
Applications that call LLM providers directly each re-implement, or more often skip, the same cross-cutting concerns:

| Pain | Without a gateway |
|---|---|
| Uncontrolled cost | A retry-loop bug or one abusive user can burn hundreds of dollars overnight; spend is discovered on the invoice. |
| No attribution | "Which tenant or feature costs what?" can't be answered. |
| Provider outages | Partial outages and 429 storms make apps fail hard. |
| Vendor lock-in | Switching or mixing providers means rewriting SDK code in every app. |
| Data leakage | Emails, card numbers and API keys pasted by users go straight to a third party. |
| Duplicate spend | Identical or near-identical questions are paid for repeatedly. |
| No visibility | No TTFT, p95 latency or error rate per model. |

**Value:** one OpenAI-compatible endpoint that makes LLM usage governable (bounded in cost, attributable, resilient and observable) with no app change beyond `baseURL`.

**Guiding constraint:** the gateway must add almost no latency and must never be the reason a request fails.

## 2. Users and use cases
| Persona | Use cases |
|---|---|
| App developer (tenant) | Swap `baseURL`; streaming that just works; use `gk/cheap` instead of a hard-coded model; survive outages. |
| Platform admin | Create tenants and keys, set rpm and budgets, revoke a leaked key, inspect spend and errors. |
| Finance / lead (read-only) | Spend per tenant per day; $ saved by cache and routing. |
| Security / compliance | PII masked before it leaves; prompts not logged by default; injection attempts blocked. |
| Portfolio reviewer | Public playground showing the pipeline live; README with measured numbers. |

End-users of tenant apps never call Gatekeeper directly; tenant keys are server-side secrets.

## 3. Functional requirements
- **FR-1 API compatibility.** `POST /v1/chat/completions` (stream and non-stream, including `tools`, `response_format`, `stream_options.include_usage`), `POST /v1/embeddings`, `GET /v1/models`. Errors use the OpenAI shape. The official `openai` npm SDK works by changing only `baseURL` and `apiKey`.
- **FR-2 Identity and tenancy.** Virtual keys `gk_…`, tenants with a plan, key revocation, admin API.
- **FR-3 Limits.** Per-key token-bucket rate limit (rpm + burst). Per-tenant monthly $ budget with reserve → reconcile. `429` + `Retry-After` + `x-ratelimit-*` headers.
- **FR-4 Guardrails.** Reversible PII/secret masking on input, restoration on output (including streams), injection scoring with a `400 policy_violation` block, and `response_format` validation of non-stream responses (`502 response_format_violation`). *(Implemented in Week 3, ADR-036 to ADR-038.)*
- **FR-5 Caching.** Exact (Redis) and semantic (pgvector), isolated per tenant, with eligibility rules, a `no-store` bypass header, and SSE replay on hits. Both on by default, switchable per tenant. A hit costs $0 (ADR-040); any cache error is a miss (ADR-039); entries never hold raw PII. *(Implemented in Week 3, ADR-034, ADR-035, ADR-041, ADR-047, ADR-048; paraphrase eval on a small 100-item set: native `SEMANTIC_SIMILARITY` embeddings alone give 81% hit but 10 wrong hits at 0.95; with the LLM judge (ADR-048) the default 0.95 gives **81% hit, 0 wrong hits, 0% negative false hits**; the earlier OpenAI-compatible embeddings gave 11% hit and 0% wrong at 0.92. A judge error is a miss.)*
- **FR-6 Routing and resilience.** `gk/*` alias resolution by policy; per-provider timeout, retries (exponential backoff + full jitter, honour `Retry-After`), circuit breaker, fallback chain (only before the first byte reaches the client).
- **FR-7 Accounting and observability.** One usage row per request (tokens, cost, TTFT, latency, overhead, cache status, provider, fallback). Response headers `x-request-id`, `x-gatekeeper-cache`, `x-gatekeeper-provider`, `server-timing`. `x-gatekeeper-trace` for `debug_trace` keys only (headers implemented in Week 4 part 1, ADR-043). OpenTelemetry GenAI spans (not yet).
- **FR-8 Dashboard and playground.** Spend, latency, cache, error and fallback charts; public read-only demo view; admin view behind GitHub OAuth; playground with one-click scenarios. Built locally in Week 4 part 1 (ADR-044 to ADR-046; the demo tenant has a $5/month budget); deployment pending.

## 4. Non-functional requirements
| NFR | Target | Verified by |
|---|---|---|
| Gateway overhead, cache-miss path without semantic lookup | p50 < 5 ms, p95 < 15 ms | k6 vs fixed-latency mock-provider |
| Extra TTFT added when streaming | < 5 ms p95 | same |
| Rate-limit correctness | Zero over-admission across 3 replicas | concurrency system test |
| Budget correctness | Overspend bounded by in-flight reservations | integration test |
| Resilience | A single-provider outage is absorbed by fallback | chaos run |
| Accounting durability | Hard crash loses at most ~1 s of usage rows; graceful shutdown loses none | crash test |
| Privacy | No raw prompts, completions or keys in logs by default | log-redaction test |
| Horizontal scale | Stateless gateway; shared state only in Redis/Postgres | 3-replica compose |
| Cost | $0 locally; free-tier infrastructure in prod | — |
| Operability | `/healthz`, `/readyz`, JSON logs, config validated at boot | — |

## 5. Scope
**Core (never cut):** streaming chat, keys + tenants + admin API, limits + budgets, OpenAI-compatible adapter (Groq, Gemini, Ollama, mock), timeouts + retries + breaker + fallback, async usage logging with cost, exact cache, PII masking, dashboard, Docker + deploy + CI, README with real numbers, demo video.

**Core but thin:** semantic cache (single-turn only), injection heuristics, `/v1/embeddings`, Anthropic adapter (fixture-tested only; no paid key).

**Optional, cut in this order if behind:** OTel spans → Anthropic adapter → LLM injection classifier → playground animation (keep a trace table) → paraphrase set from 200 down to 100.

**Out of scope:** Kubernetes, Kafka, microservices, ORMs, multi-region, tenant self-serve sign-up, invoicing, RBAC, prompt management, image/audio endpoints, `n > 1`.
