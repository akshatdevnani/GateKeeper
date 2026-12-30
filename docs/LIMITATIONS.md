# Limitations

What Gatekeeper doesn't do (yet), and why. Kept honest: weak points are listed, not hidden.

## By design
| Limitation | Why |
|---|---|
| No fallback after the first byte is streamed | A different model can't continue another model's partial answer. An error event is sent instead. |
| `n > 1` unsupported | Complicates streaming, caching and accounting for little value. |
| No image/audio endpoints; PII scanning covers text parts only | Scope. |
| Gateway sets `max_tokens` when omitted | Needed for bounded budget reservations (ADR-019). |
| Key revocation and budget/plan changes take up to 30 s | In-process auth cache (ADR-015); the Week 2 pub/sub invalidation was not built. |
| Limits are approximate while Redis is down | Hybrid degraded mode (ADR-009, ADR-033). |
| Up to ~1 s of usage rows lost on a hard crash | Async batched writer (ADR-014). |
| Stream timing can't be sent as response headers | Headers go out with the first byte; timings are in the usage row. |
| Injection scoring is defence-in-depth, not a guarantee | No detector catches all prompt injection (OWASP LLM01). |
| Semantic cache can return wrong answers | Similarity ≠ equivalence. At the default 0.92 the paraphrase eval found 0 wrong hits, but on a small 100-item set (at 0.90 it found one: simple vs compound interest); see `docs/TESTING.md` T-095. |
| PII masking finds cards, Aadhaar, PAN, emails, phones and secrets only: no names or addresses | Pattern detectors only; no NER model (ADR-036). |
| Luhn-valid IDs and 10-digit numbers may be over-masked | The detectors favour recall; the placeholder is restored in the answer, so the cost is a worse prompt for the model. |
| Tool-call arguments and images are not scanned; the embeddings route is not masked | Scope: text and text parts of chat messages only. |
| Injection heuristics miss mild jailbreaks, "sudo mode" phrasing and a fake `System:` line | Rules are weighted regexes (ADR-037). Measured on the corpus: 42/47 detected (89.4%), 1/47 false positive (2.1%). |
| Output PII leak detection is log-only for clients | Warn log with counts; the response is not altered or blocked (ADR-036). |
| Live streams are restored as plain text, not JSON-aware | A streamed `response_format` answer is restored per delta; the JSON-safe restore only applies to non-stream responses and to what is stored (ADR-036). |
| A `response_format` violation is a 502, with no repair or retry | ADR-038. Tokens are still billed. |
| No singleflight on the exact cache | Concurrent identical misses all go upstream. |

## Environment
| Limitation | Why |
|---|---|
| One production replica; 3-replica results are from local docker compose | Free tiers (ADR-017). |
| Free-tier cold starts on Render | The service spins down after 15 minutes idle and takes about a minute to wake; the first request then waits (or times out). Reported separately from warm-instance numbers. |
| Neon free-tier compute limits | Compute autosuspends when idle (first query after a pause is slow) and has a small CPU/RAM and connection budget, hence `DATABASE_POOL_MAX=5` (ADR-028). |
| Only Groq models in production | `GROQ_API_KEY` is the only provider secret on Render; no mock or Ollama there (ADR-028). |
| The token admin API is off in production | `ADMIN_TOKEN` stays unset on Render. Since Week 4 the dashboard's `/api/admin/*` works there for GitHub-allowlisted sessions only (ADR-044, amending ADR-028); `pnpm admin` against Neon still works. |
| Anthropic adapter is fixture-tested only; it has no embeddings, drops `response_format` and other parameters (so no `json` capability) | No paid key (ADR-018, ADR-029). |
| Circuit breakers and the `gk/fast` latency EWMA are per replica | Each replica learns separately; a provider may be open on one replica and closed on another (ADR-030, ADR-031). |
| An ambiguous Redis timeout may over-count spend until the next rebuild | No reservation ids: a timed-out admit or reconcile may or may not have run. Fail-closed by choice (ADR-033). A timed-out reconcile can also double-apply or lose a delta. |
| Small accuracy windows in the budget counter | (a) A rebuild from Postgres misses usage rows still in the ~1 s writer batch; (b) local in-flight reservations at the degraded→healthy handoff are not in Redis until they settle (seconds); (c) before a Postgres baseline is known, degraded mode under-counts (provisional) (ADR-033). |
| Degraded or local mode is per replica | Limits are `rpm / GATEWAY_REPLICAS`; without `REDIS_URL` the gateway runs only this way. The reconcile replay queue is bounded at 10,000 (oldest dropped with a warning). |
| The sliding-window limiter is not wired | Implemented and tested in `packages/ratelimit`, but the playground uses a simpler per-session **fixed** window (`gk:ipw:*`), which can admit up to 2× the limit across a window boundary (ADR-046). |
| The budget month is the gateway's UTC clock at request start | Redis `TIME` is used for refill, but the month key comes from the request timestamp, so a request never straddles two months. Clock skew can only mis-assign requests near a month boundary. |
| SDK retries stack with gateway retries | The official SDKs retry 2× by default; with 3 calls per candidate and up to 4 candidates one client call can cause many upstream calls. Bounded by the 60 s start deadline. |
| Explicit-model fallback may substitute a model | On by default so pinned models survive outages; same tier, other provider. Opt out with `x-gatekeeper-fallback: off`; the model served is in `x-gatekeeper-model`. |
| No cross-model fallback for embeddings | Different vector spaces (ADR-032). |
| Semantic lookup adds embedding latency | External embedding API (ADR-011); reported separately from the core overhead metric. |
| The embed call adds latency on eligible misses (up to 1000 ms) | `SEMCACHE_EMBED_TIMEOUT_MS` defaults to 1000 (ADR-041). A timeout skips the lookup; the answer is still stored by a background re-embed (2 s). Embed latency was measured from India (p50 440 ms, p95 859 ms over 10 calls), not from Render. The 0-wrong-hit claim at 0.92 comes from a small 100-item set. |
| The semantic cache is off in production until `GEMINI_API_KEY` is set | No embedder is configured on Render yet; the exact cache works. |
| Mock embeddings carry no meaning | Bag-of-words feature hashing: similar words give similar vectors, so compose demos work for rewordings that share words, not for true paraphrases. Eval numbers need the real model. |
| `/api/health/providers` and the circuit-breaker view are per replica | Same as the breakers themselves; with one prod replica it is the whole truth, with three the page shows whichever replica answered (the body names it). |
| `gk/auto` is a heuristic, not a classifier | Short but hard prompts score low and go to the small tier; long easy prompts can go large. Threshold 0.5 and weights are untuned guesses until measured (ADR-042). |
| The playground does not know the visitor's IP | Behind Vercel → Cloudflare → Render, `request.ip` is a rotating Vercel egress address for any `TRUST_PROXY_HOPS`. Chat is therefore limited per playground session; the per-IP cap on session creation is effectively per Vercel egress IP (shared by visitors behind it). One person can open several sessions by solving Turnstile several times; the demo key's rpm and the $5 budget are the hard caps (ADR-046). |
| Sessions cannot be revoked individually | Stateless signed cookies (8 h); rotate `SESSION_SECRET` to log everyone out (ADR-044). |
| No playground in the default `docker compose up` | The gateway container runs with `NODE_ENV=production`, where the playground needs `TURNSTILE_SECRET` (Cloudflare''s always-pass test secret works), `SESSION_SECRET` and a `DEMO_API_KEY`; the demo key is only printed by the `seed` service after the gateway started, so it has to be copied into `.env` and the gateway recreated. Dev login (`ADMIN_DEV_LOGIN`) is development-only, so it is not available in compose either. Run the gateway from source for the full local dashboard (README). |
| The dashboard bundle is about 765 kB, unsplit | One chunk for all pages (Recharts is the bulk); code-splitting is not done. |
| Port 8080 may be taken on a dev machine | Start the gateway on another port (`PORT`) and point Vite at it with `GATEWAY_URL`. |
| Spend and request views read `usage` with no rollups | Fine for the demo's volume; a 92-day window is the cap (ADR-045). |

## Not implemented yet
Features deferred or cut (see the cut line in `AGENTS.md`). Done so far: auth, usage rows, streaming proxy, providers, routing, retries/breaker/fallback, rate limits and budgets, embeddings, exact and semantic caches, PII masking, injection scoring, `response_format` validation. Built locally in Week 4 part 1 (deploy pending): the dashboard, the playground, `gk/auto`, the trace header, `server-timing` and the stats API. Still to come: the real-embedder paraphrase numbers, the optional LLM injection classifier, OTel spans, k6 and chaos runs, the demo video, and deploying the dashboard and playground.

| Item | Why deferred |
|---|---|
| mock-provider: no `tool_calls` responses, no random error-rate mode | Not needed yet; `/v1/embeddings` was added in Week 2 (ADR-032). Add the rest for chaos runs. |
| Ollama passthrough not live-tested | Groq was verified live on 2026-11-29 (T-018). Ollama is the same OpenAI-compatible client; verify it if it's used. |
| Provider model retirements break the defaults (Groq's Llama models were retired on 2026-08-16) | Override `GROQ_MODELS` in `.env`; on Render, first run `pnpm admin price:set` against Neon for each new model, then update `GROQ_MODELS` in the Render dashboard, otherwise boot exits (a catalogue model without a price); check the provider's deprecation page before each Ship. |
| Revoking or disabling a key takes up to 30 s on other replicas (immediate on the replica that handled it) | In-process auth cache (ADR-015, ADR-024). Unknown keys are negative-cached for 5 s. |
| A migration cannot use `CREATE INDEX CONCURRENTLY` or other non-transactional statements | Each file runs in one transaction. Build such indexes by hand before the migration, or add a non-transactional mechanism. |
| Rows in `usage_default` for a month with no partition | Handled: `gk_ensure_usage_partitions` creates the partition as a standalone table, moves that month's rows out of `usage_default`, then attaches it (it briefly locks `usage_default` against writes). A very large `usage_default` makes that step slow and can hit the pool's 5 s statement timeout on the daily job; run `SELECT gk_ensure_usage_partitions(3)` from `psql` with `SET statement_timeout = 0` to finish it. |
| `last_used_at` is batched (up to 60 s stale) and lost on a hard crash | Avoids a write per request. |
| Retries and fallback cover only failures before the first streamed byte | After commit an error event is sent (ADR-030). A request that exhausts retries, fallbacks and the 60 s start deadline returns the last real error. |
| Token counts on a client abort or mid-stream failure are estimates (`chars/4`, about ±20%, `usage_estimated = true`) | Providers send usage only at the end; no tokenizer dependency (ADR-025). |
| A crash loses at most ~1 s of `usage` rows | Async batched writer (ADR-014). |
| Groq's cached-input price is assumed equal to its input price | Groq publishes none; conservative. |
| Prices must be updated by hand (`pnpm admin price:set`) when providers change them | No price feed. |
| Pre-auth 401s are not in `usage` | The table requires `tenant_id`; they are log-only (ADR-025). |
| A client that disconnects before the handler runs (mid-upload) is recorded as 499 after a 5 s grace; on shutdown the drain is bounded, so such a request may be missing | ADR-025. |
| A cost above Postgres `bigint` (2^63-1 micro-dollars) is clamped, not exact | Unreachable at real prices; recorded with a warning rather than as 0. |
| Response `model` is the provider's name (`mock-small`), not the public id (`mock/mock-small`) | Events are forwarded byte-for-byte; rewriting every chunk costs CPU for little value. The public id actually served is in the `x-gatekeeper-model` header (Week 2). |
| Compose stack is local-only; each `docker compose up` mints a new `local-dev` key | Seed service prints a random key by design (ADR-027). Images run TypeScript directly (no compile step); the first request needs `docker compose logs seed`. |
