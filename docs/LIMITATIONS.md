# Limitations

What Gatekeeper doesn't do (yet), and why. Kept honest: weak points are listed, not hidden.

## By design
| Limitation | Why |
|---|---|
| No fallback after the first byte is streamed | A different model can't continue another model's partial answer. An error event is sent instead. |
| `n > 1` unsupported | Complicates streaming, caching and accounting for little value. |
| No image/audio endpoints; PII scanning covers text parts only | Scope. |
| Gateway sets `max_tokens` when omitted | Needed for bounded budget reservations (ADR-019). |
| Key revocation takes up to 30 s | In-process auth cache (ADR-015). |
| Limits are approximate while Redis is down | Hybrid degraded mode (ADR-009). |
| Up to ~1 s of usage rows lost on a hard crash | Async batched writer (ADR-014). |
| Stream timing can't be sent as response headers | Headers go out with the first byte; timings are in the usage row. |
| Injection scoring is defence-in-depth, not a guarantee | No detector catches all prompt injection (OWASP LLM01). |
| Semantic cache can return wrong answers | Similarity ≠ equivalence; wrong-hit rate is measured and published. |

## Environment
| Limitation | Why |
|---|---|
| One production replica; 3-replica results are from local docker compose | Free tiers (ADR-017). |
| Free-tier cold starts on Render | The service spins down after 15 minutes idle and takes about a minute to wake; the first request then waits (or times out). Reported separately from warm-instance numbers. |
| Neon free-tier compute limits | Compute autosuspends when idle (first query after a pause is slow) and has a small CPU/RAM and connection budget, hence `DATABASE_POOL_MAX=5` (ADR-028). |
| Only Groq models in production | `GROQ_API_KEY` is the only provider secret on Render; no mock or Ollama there (ADR-028). |
| Admin API is off in production | Tenants and keys are created locally with `pnpm admin` pointed at Neon (ADR-028). |
| Anthropic adapter is fixture-tested only | No paid key (ADR-018). |
| Semantic lookup adds embedding latency | External embedding API (ADR-011); reported separately from the core overhead metric. |

## Not implemented yet
Most of the gateway: so far only the scaffold and `mock-provider` exist. This section lists features deferred or cut (see the cut line in `AGENTS.md`).

| Item | Why deferred |
|---|---|
| mock-provider: no `tool_calls` responses, no `/v1/embeddings`, no random error-rate mode | Not needed until the provider adapters (tools), embeddings route and chaos runs. Add them then. |
| Ollama passthrough not live-tested | Groq was verified live on 2026-11-29 (T-018). Ollama is the same OpenAI-compatible client; verify it if it's used. |
| Provider model retirements break the defaults (Groq's Llama models were retired on 2026-08-16) | Override `GROQ_MODELS` in `.env`; on Render, first run `pnpm admin price:set` against Neon for each new model, then update `GROQ_MODELS` in the Render dashboard, otherwise boot exits (a catalogue model without a price); check the provider's deprecation page before each Ship. |
| Rate limits, budgets, `usage` rows | Auth is implemented (Step 5); limits and budgets are Week 2 and usage rows are implemented in Step 6. |
| Revoking or disabling a key takes up to 30 s on other replicas (immediate on the replica that handled it) | In-process auth cache (ADR-015, ADR-024). Unknown keys are negative-cached for 5 s. |
| A migration cannot use `CREATE INDEX CONCURRENTLY` or other non-transactional statements | Each file runs in one transaction. Build such indexes by hand before the migration, or add a non-transactional mechanism. |
| Rows in `usage_default` for a month with no partition | Handled: `gk_ensure_usage_partitions` creates the partition as a standalone table, moves that month's rows out of `usage_default`, then attaches it (it briefly locks `usage_default` against writes). A very large `usage_default` makes that step slow and can hit the pool's 5 s statement timeout on the daily job; run `SELECT gk_ensure_usage_partitions(3)` from `psql` with `SET statement_timeout = 0` to finish it. |
| `last_used_at` is batched (up to 60 s stale) and lost on a hard crash | Avoids a write per request. |
| No retries, circuit breaker or fallback yet | Week 2 (ADR-013). A single provider failure is returned to the client. |
| Token counts on a client abort or mid-stream failure are estimates (`chars/4`, about ±20%, `usage_estimated = true`) | Providers send usage only at the end; no tokenizer dependency (ADR-025). |
| A crash loses at most ~1 s of `usage` rows | Async batched writer (ADR-014). |
| Groq's cached-input price is assumed equal to its input price | Groq publishes none; conservative. |
| Prices must be updated by hand (`pnpm admin price:set`) when providers change them | No price feed. |
| Pre-auth 401s are not in `usage` | The table requires `tenant_id`; they are log-only (ADR-025). |
| A client that disconnects before the handler runs (mid-upload) is recorded as 499 after a 5 s grace; on shutdown the drain is bounded, so such a request may be missing | ADR-025. |
| A cost above Postgres `bigint` (2^63-1 micro-dollars) is clamped, not exact | Unreachable at real prices; recorded with a warning rather than as 0. |
| Response `model` is the provider's name (`mock-small`), not the public id (`mock/mock-small`) | Events are forwarded byte-for-byte; rewriting every chunk costs CPU for little value. Revisit with aliases (Week 2). |
| Compose stack is local-only; each `docker compose up` mints a new `local-dev` key | Seed service prints a random key by design (ADR-027). Images run TypeScript directly (no compile step); the first request needs `docker compose logs seed`. |
