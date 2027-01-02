# Interview prep

Questions a reviewer is likely to ask, with the explanation I should be able to give. Answers get refined with real numbers and real incidents as the project is built.

## The 5-minute walkthrough
1. The diagram ([ARCHITECTURE.md](ARCHITECTURE.md)).
2. One streaming request end to end.
3. Three trade-offs (pick from [TRADEOFFS.md](TRADEOFFS.md)).
4. One failure and how it was fixed (from the implementation log).
5. The numbers.

## Questions
**Why build a gateway instead of a client library?**
A library must be re-implemented per language and can't enforce shared limits or budgets across apps and replicas. A gateway centralises policy, keys and accounting, at the cost of one network hop — which is why overhead is the headline metric.

**How does the rate limiter stay correct across 3 replicas?**
One Lua script (`admit.lua`) does refill, check, decrement and the budget reserve atomically in Redis. Time comes from Redis `TIME`, not replica clocks. A tenant's bucket and spend keys share a `{t:<tenant>}` hash tag so one script can touch both (and stays valid on a cluster). Tokens are integer fixed-point (60000 per token) so refill is exact. The script validates first and writes last, so a denial changes nothing. Proof: tests fire 200 parallel admits at burst 10 and exactly 10 pass; 50 parallel reserves of 30 on a 1000 budget admit exactly 33 and spend is 990. End to end, `tests/system` runs 3 real gateway processes on one Redis: 60 concurrent requests round-robin on rpm 60 / burst 10 admit 10 (+ at most 1 per elapsed second of refill), and a 130-micro budget hit by 40 concurrent requests never overspends by more than one reservation, with the Redis counter equal to Postgres `SUM(cost_micros)` after settling.

**Why a Lua script and not MULTI/WATCH or a Postgres transaction?**
The decision depends on two values (tokens and spend) and must change both or neither. Lua gives that in one round trip with no retry loop. WATCH retries under contention; a Postgres row lock puts a write and a lock on every request, against the overhead budget. Cost: the logic lives in a second language, so it gets its own parity tests against the in-memory `LocalBucket`.

**How do you stop 100 concurrent requests from overspending a budget?**
Reserve the maximum possible cost (prompt estimate × input price + `max_tokens` × output price, maximised over every fallback candidate) in the same atomic script, then reconcile with the real cost. Overspend is bounded by in-flight reservations. Settlement is order-independent: it runs when both the reservation and the actual cost are known, and a client that leaves mid-admission gets its reservation returned. Cost of the approach: pessimistic reserves can deny slightly early near the limit.

**Why can't you fall back mid-stream, and what exactly is "before the first byte"?**
The client already has part of an answer from model A; model B can't continue it coherently. So an *attempt* includes reading the stream up to the first client-visible event (content, tool call, finish or wanted usage). A role-only chunk doesn't count: if the provider sends a role chunk and dies, we still fall back. That pre-commit data sits in a 64 KiB-capped buffer. After commit we send an error event instead.

**Why a breaker permit per attempt, and why aren't client aborts counted?**
A retry must not ride on a stale permit or an old half-open probe, so every real call takes a fresh one; stale results are then harmless. A client hanging up says nothing about the provider, so an abort releases the permit without counting. Otherwise a flaky client could open the breaker for everyone.

**What happens when Redis goes down, and when it comes back?**
Hybrid mode: each replica uses a local bucket at `rpm / replicas` (and the same for burst) and a budget check from last-known Postgres spend plus local in-flight; reconcile deltas are queued (bounded) for later. On recovery the replica pings, drains the queue and only then goes healthy, so it never admits against a counter missing its own earlier spend. If the spend key is simply missing it is rebuilt from Postgres with `SET NX`. A timed-out call is ambiguous, so we fail closed: spend may be over-counted until the next rebuild, never silently forgiven.

**Why is there no fallback for embeddings?**
Different embedding models produce different vector spaces and dimensions. Falling back would silently mix them in one index and corrupt search. An outage is surfaced instead, and Gemini is pinned to 768 dimensions to match the pgvector column.

**Why fallback on by default for explicit models?**
A pinned model with no outage protection defeats the product. The substitute is same-tier, on another provider, and visible in `x-gatekeeper-model`; clients opt out with `x-gatekeeper-fallback: off`.

**How do you know the semantic cache isn't returning wrong answers?**
A labelled paraphrase set (100 bases, each with a paraphrase and a "near but different" negative) run with Gemini `gemini-embedding-001`; I report wrong-hit rate next to hit rate. First run (OpenAI-compatible endpoint, no task type): 0.98 1% hit; 0.95 4%; 0.92 11% with 0% wrong; 0.90 21% with one wrong hit ("simple" vs "compound" interest at 0.9197). But obvious paraphrases ("capital of india?" vs "what is capital of India?") scored only 0.777. Switching to the native API with `taskType: SEMANTIC_SIMILARITY` lifted paraphrases to ~0.99 but also the adversarial negatives: at 0.95 hit rate 81% with 10% wrong hits; at 0.98 27% hit rate with 1 wrong hit; the worst negative (an argument swap) scores 0.9975, so no threshold gets zero wrong hits. Embeddings cannot separate those, so ADR-048 adds a second stage: at 0.95 (recall) an LLM judge (Groq qwen3.8-27b, temperature 0, 8 tokens, the two questions as quoted JSON, serve only if the reply starts with `SAME`) confirms each candidate. Result on the 200 queries: 81% hit, 0 wrong hits, 0% negative false hits (the judge rejected all 10 wrong candidates, including the 0.9975 swap), versus 11% hit for the old setup and 10 wrong hits for embeddings alone. Judge latency p50 149 ms, p95 362 ms, only on candidates. I say plainly that the set is my own and small, that only 0.95 and 0.97 were judged (Groq free tier: 100 requests/day), and that a judge error is a miss. Injection of the judge via the shared demo cache is mitigated by the guard-first pipeline, quoted data, the strict parse and tenant isolation. Beyond the number, the design limits the damage: lookups are filtered by tenant, model, context hash and embedding model; only single-turn plain-text requests qualify; PII prompts never use it. The cost is an embed call (~430 ms from India) on eligible requests, and the trace says why a request missed (`reason`, nearest similarity).

**Why is an exact-cache hit still rate limited, and why is it $0?**
The limiter protects the gateway itself, so a hit consumes a token; the budget reservation is reconciled to 0 because no provider was called (ADR-040).

**Why did you reject Ajv for `response_format`?**
It compiles schemas into generated code, and schemas come from tenants. `@cfworker/json-schema` interprets them instead. A violation is a 502 with tokens billed, no repair or retry (ADR-038).

**How good is the injection detector?**
Weighted heuristic rules, threshold 0.8, linear-time regexes: 89.4% detected (42/47) and 2.1% false positives (1/47) on my corpus. It misses mild jailbreaks, "sudo mode" and a fake `System:` line. It is defence in depth, and an LLM classifier is deferred.

**What did code review catch in Week 3?**
Two GPT rounds found real bugs, for example raw provider PII being cached, a masking-off leak into the semantic cache, a stream that failed validation seeding a cache hit, a quadratic regex and a stalled Postgres lookup (see the implementation log).

**Why partition the usage table?**
Append-only, fastest-growing table; dropping a month is O(1) retention. Cost: unique constraints must include `ts`, so idempotency uses `(request_id, ts)` with `ts` fixed at request start.

**Why store money as integer micro-dollars?**
Floats drift; integers are exact and fast in both JS and SQL. Cost is snapshotted per row so price changes never rewrite history.

**How is PII handled in streams?**
Placeholders are restored through a small rolling buffer that holds back only a possible placeholder prefix, so a placeholder split across chunks is still restored without delaying other text. Tests split at every point and every pair of points. Held text is flushed before the finish chunk. Limit: live streams restore as plain text, not JSON-aware.

**Why is `gk/auto` a heuristic and not an LLM classifier?**
A classifier call adds latency and cost to every request, which is exactly what the router exists to cut, and it is itself a failure point. A weighted score (length, code, reasoning keywords, tools, JSON mode) costs microseconds, is deterministic and shows its reasons in the trace. The price is accuracy; the threshold is a guess until measured, and an LLM classifier stays an optional upgrade (ADR-042).

**How does the playground use a real key without exposing it?**
The demo key lives only in the gateway's environment. The browser passes a Cloudflare Turnstile check and gets a signed `gk_play` session cookie (30 min, a random session id); the gateway attaches the key server-side and runs the normal pipeline, so limits, budget and trace are real. A per-session fixed-window limit and the demo tenant's $5/month budget cap abuse (ADR-046).

**Why a hand-rolled OAuth login and a stateless cookie?**
The flow is two HTTP calls plus an allowlist; a library or session store would add a dependency or a table for one admin. The cookie is `base64url(json).HMAC`, with the kind in the MAC so a play cookie can't be used as a session. The cost is no per-session revocation (rotate the secret). CSRF is handled by `SameSite=Lax`, JSON-only bodies and an Origin check (ADR-044).

**How do you show fallback in a demo without breaking a provider?**
A `debug_trace`-only fault header makes the first candidate fail with a synthetic 503 before any provider call and without reporting to the circuit breaker, so the real fallback path runs but no real breaker state is poisoned (ADR-043).

**Why did the playground stop binding sessions to an IP?**
It broke in production. The cookie was tied to an IP hash, but the browser reaches Render through Vercel's rewrite and Cloudflare, and the gateway saw a different Vercel egress IP on almost every request, with `TRUST_PROXY_HOPS` at 2 and at 3. Every Send returned 401. I found it by comparing `remoteAddress` in the Render logs for the session call and the chat call. The fix was to bind the cookie to a random session id and limit per session; abuse is still bounded by one captcha per session, the key's rpm and the $5 budget. Lesson: the client IP behind a chain of proxies you don't control is a guess; prove it from logs before building on it (ADR-046).

**What would you change at 100× scale?**
_(To write after load testing: likely Redis Cluster, rollup tables / ClickHouse for analytics, shared breaker state, worker threads for guardrails, possibly Go for the proxy core.)_
