# Testing

> Status: strategy defined; no tests exist yet. Results are recorded here only after they're actually run.

## Rules
- **No test calls a real paid API.** Providers are replaced by `mock-provider`, recorded fixtures, or a fake embedder.
- Unit tests for pure logic; integration tests against docker-compose Redis/Postgres + `mock-provider`.
- Every task ships with tests that would fail without the change.

## Layers
| Layer | Covers | Location / tools |
|---|---|---|
| Unit | Luhn, Verhoeff, PAN and secret detectors; placeholder map; streaming restorer; cache-key canonicalisation; cost maths; backoff/jitter; breaker state machine (fake clock); routing policy | next to code; Vitest; `fast-check` for properties such as "mask → restore = identity" and "any chunking restores identically" |
| Lua scripts | Refill, burst, server time, reserve/reconcile, TTLs | `packages/ratelimit`; real Redis |
| Adapter contract | Provider SSE fixtures → OpenAI chunks; Anthropic ↔ OpenAI incl. `tool_use` | `packages/providers`; snapshot tests on sanitised fixtures |
| Integration | Auth, limits, cache, fallback before first byte, abort cancels upstream, usage row written | `apps/gateway`; compose services |
| Compatibility | Official `openai` SDK: stream, non-stream, tools, error classes | `tests/compat` |
| Concurrency | 3 replicas: admitted ≤ capacity; overspend ≤ reservation bound | `tests/replicas` |
| Security | Cross-tenant cache, revoked key, admin without auth, log redaction (planted secrets), injection corpus (OWASP LLM01) | gateway + `tests/` |
| Eval | 200 paraphrase pairs + "near but different" negatives → hit and wrong-hit rate at 0.90 / 0.95 / 0.98 | script; results in this file |
| Load / chaos | Overhead p50/p95 vs fixed-latency mock; sustained RPS × 3 replicas; provider killed mid-run | `load/` (k6), `tests/chaos` |

## Test case register
| ID | Case | Layer | Status |
|---|---|---|---|
| T-001 | Smoke: workspace TS module imports and runs under Vitest | Unit | Pass |
| T-002 | mock-provider: header/env behaviour parsing, bounds (chunks ≤ 10 000, delays ≤ 2^31−1) | Unit | Pass |
| T-003 | mock-provider: completion/stream chunk builders, token counts, `max_tokens` truncation, usage chunk | Unit | Pass |
| T-004 | mock-provider HTTP: auth, routes, errors (OpenAI shape), stream format + `[DONE]`, forced status + `Retry-After`, hang, fault stream sends no finish/usage, 413 counted as error, malformed UTF-8 → 400, tool-call history accepted, stats reset ignores in-flight requests | Integration (port 0) | Pass |
| T-005 | mock-provider: client abort mid-stream counted as `aborted` | Manual live | Pass |
| T-006 | gateway config: defaults, coercion, all invalid vars reported, timer caps | Unit | Pass |
| T-007 | gateway health: `/healthz`; `/readyz` empty / failing / sync-throwing (no unhandled rejection) / timeout / draining (before and during checks) | Integration (`inject`) | Pass |
| T-008 | gateway request id: valid echoed, unsafe replaced by UUID, present on errors and 404s | Integration (`inject`) | Pass |
| T-009 | gateway errors: OpenAI shape for 404, invalid JSON, 413, 415, bad URL (`invalid_url`), draining 503; 5xx never leak messages (`expose` opt-in); statuses preserved; allowlisted headers forwarded; handler `SyntaxError` → 500 | Integration (`inject`) | Pass |
| T-010 | gateway logs redact `authorization` and `x-api-key` | Integration (`inject`) | Pass |
| T-011 | gateway process: bad config exits 1 before listening; Ctrl-C drains and exits 0 | Manual live | Pass |
| T-012 | sse-proxy parser: every byte split, CR/LF/CRLF, comments and control blocks, multi-line, UTF-8 split, BOM, size limit (complete and partial events), linear-time guard; writer backpressure and close | Unit | Pass |
| T-013 | providers client: auth header, typed errors with structured fields only, `retry-after`, bounded and best-effort error body (stalled 429 keeps its status), network error without the key, headers/total/idle timeouts, abort vs timeout | Integration (loopback) | Pass |
| T-014 | gateway catalogue and `/v1/models`: only enabled providers, prefixed ids | Unit and integration | Pass |
| T-015 | gateway chat: validation 400/404; non-stream passthrough; stream chunks and `[DONE]`; usage chunk dropped or kept; error mapping 400/401/404/429/503/hang/stalled body; redaction of key and Bearer token in body and logs; in-band error replaced; CR `[DONE]` flushed; usage-only first event then idle → 504; invalid JSON → 502; escaped keys; heartbeat forwarded; fail-after-chunks and idle timeout → error event; client abort → upstream aborted; metrics fields and rejected-request records | Integration (mock in-process, real HTTP) | Pass |
| T-016 | gateway + mock live: models, normal and streamed requests, client disconnect mid-stream → mock `aborted: 1`, gateway `client_aborted` | Manual live | Pass |
| T-017 | TTFT recorded on the first `reasoning` delta (reasoning models stream reasoning before content) | Integration (loopback) | Pass |
| T-018 | gateway + real Groq (`openai/gpt-oss-20b`/`-120b`): models, non-stream, stream, `include_usage` accepted, upstream 400 mapping, client abort | Manual live | Pass |
| T-019 | key helpers: `gk_`+43 chars format, SHA-256 hash, 8-char prefix, well-formed regex | Unit | Pass |
| T-020 | auth cache: LRU eviction, TTL via injected clock, separate negative cache, coalesced concurrent misses, evict-by-key vs in-flight lookup | Unit | Pass |
| T-021 | authenticate hook (fake store): missing header; malformed key without store call; unknown/revoked/disabled give identical 401 + `www-authenticate`; lowercase `bearer`; store failure 503; cached key survives store outage; `tenant_id`/`key_id` in usage log; probes need no key | Integration (`inject`) | Pass |
| T-022 | CLI helpers: USD→micros exact parsing (`0.000001`, `5`, rejects 7 decimals, negatives, `1e3`), ints, UUIDs | Unit | Pass |
| T-023 | config: `DATABASE_URL` required/scheme, `MIGRATE_ON_BOOT` strict, `ADMIN_TOKEN` length, new defaults, `loadDatabaseConfig` | Unit | Pass |
| T-024 | migrations on real Postgres: apply, idempotent rerun, partitions (idempotent, row lands in monthly partition), tampered checksum, missing file, concurrent runs under the advisory lock, rollback of a failing file, name validation, CRLF-normalised checksum | Integration (docker Postgres) | Pass |
| T-025 | repository: tenant/key CRUD, plan rule for `debug_trace`, idempotent revoke, `findKeyByHash` join, `touchKeys` | Integration (docker Postgres) | Pass |
| T-026 | admin HTTP API end to end with a real pool: 404 without `ADMIN_TOKEN`, 401, create tenant/key, key works on `/v1/models`, instant revoke on the same replica, no hash leak, `no-store` | Integration (docker Postgres) | Pass |
| T-027 | live smoke: `db:migrate` twice (second applies nothing), `db:seed`, gateway `/v1/models` 401 without key and 200 with it, `/readyz` `postgres: ok`, admin 200 | Manual live | Pass |
| T-028 | auth cannot be bypassed via `/%761/models`, `/%76%31/…`, absolute-form targets, trailing slash, query string, `HEAD`, POST chat: always 401/404 and no store call | Integration (`inject`) | Pass |
| T-029 | revocation: evict by key hash (uppercase-UUID revoke still takes effect); a request after a revoke never reuses a lookup that started before it | Unit + integration (docker Postgres) | Pass |
| T-030 | `gk_ensure_usage_partitions` moves rows stuck in `usage_default` into the newly created partition (indexes present, routing works) | Integration (docker Postgres) | Pass |
| T-031 | `last_used_at` tracker: flushes serialised; ids from a failed flush are retried once at shutdown | Unit (deferred failing write) | Pass |
| T-032 | CLI `--rpm`/`--burst` outside 1..2147483647 is a usage error | Unit | Pass |
| T-033 | `computeCostMicros`: zero/null tokens, cached split, cached > input clamps uncached to 0, ceil rounding (1 token at 75,000/Mtok = 1 micro), exact BigInt for large values, unsafe result throws | Unit | Pass |
| T-034 | Price book lookup: latest `effective_from <= at`, future price not yet effective, unknown model undefined; a failed refresh keeps the last good copy | Unit | Pass |
| T-035 | Missing-price boot check lists catalogue `provider/model` pairs with no price effective now | Unit + integration (docker Postgres) | Pass |
| T-036 | Token estimator: string content, array text parts, tool-call args, `reasoning`/`reasoning_content` deltas, malformed input | Unit | Pass |
| T-037 | Usage writer: flush at 100 rows, timer flush at 1 s, shutdown drains in batches of 100 | Unit (fake sink, fake timers) | Pass |
| T-038 | Usage writer: failed insert keeps rows in order, retries with 1 s/2 s backoff, backoff resets after success | Unit (fake sink, fake timers) | Pass |
| T-039 | Usage writer: full queue drops the oldest rows, counts them, warns at most once per 10 s | Unit | Pass |
| T-040 | Usage writer: shutdown waits for the in-flight flush and writes rows that arrived meanwhile; unwritten rows are logged; `enqueue` never throws; batch size under the 65,535-parameter limit | Unit | Pass |
| T-041 | CLI `price:set`/`price:list`: invalid or missing flags, bad decimals and dates are usage errors (exit 2 before any DB access) | Unit + spawned CLI | Pass |
| T-042 | Migration 0002 seeds the five list prices; `price:set` adds a dated row, keeps history, a duplicate is rejected, and the price book sees it after a refresh | Integration (docker Postgres) | Pass |
| T-043 | Chat non-stream and stream each write exactly one usage row with provider-reported tokens and the exact `mock-small` cost | Integration (real pool, in-process mock) | Pass |
| T-044 | One usage row per path: 400 validation (provider null), 404 unknown model, upstream 5xx, upstream timeout (tokens null, cost 0) | Integration (real pool, in-process mock) | Pass |
| T-045 | Client abort mid-stream, mid-stream upstream failure and a stream without a usage chunk: one row, `usage_estimated`, estimated tokens and cost; abort sets `client_aborted` | Integration (real pool, in-process mock) | Pass |
| T-046 | Usage row lands in the current monthly partition; a duplicate `(request_id, ts)` insert is ignored; a hostile `model` string is stripped of control characters and truncated | Integration (docker Postgres) | Pass |
| T-047 | Shutdown ordering: an in-flight stream finishes and its row is flushed before the pool closes | Integration (real pool, in-process mock) | Pass |
| T-048 | Review fix 1: two requests reusing one `x-request-id` write two rows with distinct `row_uid`; a retry of the same `(row_uid, ts)` is ignored; migration 0003 leaves only `usage_row_uid_ts_key` on the parent and partitions created afterwards (and `usage_default`) carry the unique index | Integration (docker Postgres) | Pass |
| T-049 | Review fix 2: a stream whose upstream cancellation is still pending when `app.close()` is called is recorded (1 row, 0 dropped); in-flight tracker drains on release, is idempotent, and times out | Integration (stubbed `fetch`) + unit | Pass |
| T-050 | Review fix 3: authenticated malformed JSON (400 `invalid_json`), oversized body (413 `request_too_large`) and wrong media type (415 `unsupported_media_type`) each write exactly one row | Integration (real pool) | Pass |
| T-051 | Review fix 4: a role-only stream that then fails keeps status 200, tokens null, cost 0, `usage_estimated` false | Integration (real pool, in-process mock) | Pass |
| T-052 | Review fix 5: cost stays `bigint` end to end: 9e15 micros/Mtok x 1.1M tokens = 9,900,000,000,000,000 read back from Postgres exactly; above 2^63-1 clamps instead of recording 0 | Unit + integration (docker Postgres) | Pass |
| T-053 | Review fix 6: `--effective-from` with more than 3 fractional digits is a usage error; `model_prices_effective_from_ms` rejects sub-millisecond values (SQLSTATE 23514) | Unit + integration (docker Postgres) | Pass |
| T-054 | Compat: `client.models.list()` returns the configured `mock/*` models (official `openai` SDK, only `baseURL` and `apiKey` changed; real gateway + mock-provider processes) | Compat (black-box, docker Postgres) | Not run |
| T-055 | Compat: non-stream completion is typed (`choices[0].message.content`, `usage`); `_request_id` equals the gateway `x-request-id`; a caller-supplied `x-request-id` is echoed; the usage row has provider tokens, `cost_micros` > 0 and a `row_uid` | Compat | Not run |
| T-056 | Compat: `for await` stream with `include_usage` yields content deltas and a last chunk with `usage` and empty `choices`; its usage row matches and is not estimated; wire-level: content-type: text/event-stream and the last SSE event is exactly one data: [DONE] | Compat | Not run |
| T-057 | Compat: `chat.completions.stream()` helper's `finalChatCompletion()` resolves with content and usage | Compat | Not run |
| T-058 | Compat: aborting mid-stream throws `APIUserAbortError` (helper) or ends iteration (raw iterator, SDK behaviour); both leave a usage row with `client_aborted` and `error_code = client_closed_request` | Compat | Not run |
| T-059 | Compat: errors map to SDK classes with `maxRetries: 0`: bad key `AuthenticationError` (401 `invalid_api_key`), unknown model `NotFoundError` (404 `model_not_found`), oversized body `APIError` (413 `request_too_large`); `code` and `type` are parsed | Compat | Not run |
| T-060 | Live (opt-in, `GK_LIVE=1`, Groq free tier): one non-stream and one stream request with `include_usage` to `groq/openai/gpt-oss-20b`; shape, usage and usage rows asserted; skips cleanly when `GK_LIVE` is unset | Live smoke | Not run |
| T-061 | Unit: empty `ADMIN_TOKEN` and `GROQ_API_KEY` (as compose passes them by default) mean unset: no admin token, no providers | Unit | Not run |
| T-062 | Container: `docker compose up --build` (isolated project, empty env file, no `.env`) reaches healthy gateway; `seed` exits 0 and prints a `gk_` key; `/readyz`, `/v1/models`, non-stream and stream chat to `mock/mock-small` succeed; a usage row exists | Container smoke | Not run |
| T-063 | Container: Postgres healthcheck uses TCP (`pg_isready -h 127.0.0.1`), so it cannot pass on the pg18 init server; images exclude `.env*` at any depth and test-only files; gateway runs as non-root `node`; `.env` is absent from both images; `docker compose stop gateway` logs `shutting down` on SIGTERM and exits 0 | Container smoke | Not run |
| T-064 | CI `docker` job runs `scripts/compose-smoke.sh`: plain `up -d`, bounded wait on postgres/redis/mock-provider/gateway health and seed exit 0, probes the address from `compose port` (must be `127.0.0.1:`), masks the key only under `GITHUB_ACTIONS`, never prints it, redacts `gk_` tokens in failure logs, `down -v` | CI | Not run |
| T-065 | Container: plain `docker build .` and `--target gateway` yield the same image (gateway is the last stage): Cmd `node src/main.ts`, WorkingDir `/app/apps/gateway`, user `node`, `HOST=0.0.0.0`, `NODE_ENV=production` | Container | Pass |
| T-066 | pg TLS: `parse()` of a Neon-style URL with `sslmode=require&channel_binding=require` gives `ssl: {}` (verified, system CAs) plus a deprecation warning, and `channel_binding` is ignored; `sslmode=verify-full` gives `ssl: {}` with no warning | Script (node, `pg-connection-string` 2.14.1) | Pass |
| T-067 | `scripts/compose-smoke.sh` after the Dockerfile reorder (isolated project `gk-step9`, ports 18180/15532/16479): healthchecks, seed, `/readyz`, `/v1/models`, chat | Container smoke | Pass |
## Results
| Date | Suite | Command | Result |
|---|---|---|---|
| 2026-11-29 | Format | `pnpm format:check` | Pass |
| 2026-11-29 | Lint | `pnpm lint` | Pass (0 problems); a scratch file with `any` + floating promise produced 2 errors as expected |
| 2026-11-29 | Typecheck | `pnpm typecheck` | Pass (root + `apps/gateway`) |
| 2026-11-29 | Unit | `pnpm test` | 1 file, 1 test, pass |
| 2026-11-29 | Native TS | `node apps/gateway/src/index.ts` | Exit 0 |
| 2026-11-29 | Local infra | `docker compose up -d --wait` | Both healthy; Postgres 18.7, pgvector 0.8.7, Redis PONG |
| 2026-11-29 | Step 2 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` | All pass; 4 files, 57 tests (43 before review fixes) |
| 2026-11-29 | mock-provider live | `node apps/mock-provider/src/main.ts` + curl | Abort mid-stream → `aborted: 1`; `x-mock-chunks: 999999999` → 400; fault stream cut with no finish/usage/`[DONE]` (curl exit 18); 2 MB body → 413 counted in `errors` |
| 2026-11-29 | Step 3 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` | All pass; 5 files, 86 tests |
| 2026-11-29 | gateway live | `node apps/gateway/src/main.ts` + curl | `/healthz` 200, `/readyz` 200 `checks:{}`; 404 and invalid JSON in OpenAI shape with caller's `x-request-id` echoed; `/%` → 400 + generated id; `PORT=abc` → exit 1 with message; real console Ctrl-C → drained, exit 0 |
| 2026-11-29 | Step 4 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` | All pass; 9 files, 167 tests (149 before review fixes) |
| 2026-11-29 | gateway + mock live | mock on port 4019 (100 ms chunk delay), gateway on port 8099 + curl | Normal: 200, 5/6 tokens, overhead 12.3 ms (first, cold request). Stream: `[DONE]`, TTFT ≈ 115 ms, overhead 1.3–3.2 ms. Disconnect at 0.5 s → mock `{"aborted":1}`, gateway `client_aborted`, overhead 0.5 ms |
| 2026-11-29 | gateway + Groq live | gateway on port 8099 with `GROQ_API_KEY` + curl | Non-stream 200, 81/118 tokens, 863 ms, overhead 6.6 ms. Stream `[DONE]`, tokens logged (so `include_usage` is accepted), overhead 3.9–9.2 ms; usage chunk present only when requested. `temperature: 5` → 400 `upstream_invalid_request`. Abort at 1.5 s → `client_aborted`. After the TTFT fix: TTFT 577 ms out of 625 ms |
| 2026-11-29 | Groq fix checks | `pnpm lint`, `pnpm typecheck`, `pnpm test` | All pass; 9 files, 168 tests |
| 2026-11-29 | Step 5 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (docker Postgres) | All pass; 17 files, 247 tests (241 before review fixes) |
| 2026-11-29 | Step 5 live | reset local DB, `pnpm db:migrate` ×2, `pnpm db:seed`, mock + gateway on port 8099 + curl | Migrate: 1 applied, then nothing applied; partitions 2026-11 to 2027-02 plus default. `/v1/models`: no key, bad key, `/%761/models`, absolute-form and `HEAD` → 401; seeded key → 200; chat 200 with key, 401 without. Admin: no token 401; tenant create; `debug_trace` on a free plan → 400; key create 201 with `no-store`; list has no hash or key; revoke by uppercase id → key 401 immediately; bad UUID → 400. Postgres stopped: cached key 200, uncached key 503 `service_unavailable`, `/readyz` 503 `postgres: fail`; recovered after restart. Ctrl-C → clean exit, `last_used_at` set. CLI: `--rpm 2147483648` and 7-decimal USD → exit 2 |
| 2026-11-30 | Step 6 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (docker Postgres) | All pass; 24 files, 313 tests (301 before review fixes) |
| 2026-11-30 | Step 6 live | `pnpm db:migrate` (0002 + 0003 applied), mock + gateway on port 8099, key via admin API, curl, then `psql` on `usage` | One row per request, each with `row_uid`. Non-stream and stream: 1 in / 4 out tokens, cost 9 micros, overhead 1–4 ms. Two parallel requests sharing `x-request-id: v6-dup` → 2 rows. Invalid JSON → 400 `invalid_json`; 5 MB body → 413 `request_too_large`; `application/xml` → 415 `unsupported_media_type`, each with a row. Client abort at 0.35 s (mock at 100 ms per chunk) → `client_closed_request`, `usage_estimated=t`, 12/3 tokens, 18 micros. Mock stopped → 502 `upstream_error`, cost 0. Ctrl-C → clean shutdown, rows present. `GROQ_MODELS=unknown/model` → exit 1 with `missing:["groq/unknown/model"]`. Gateway does not forward `x-mock-*`, so a role-only stream failure was covered by integration tests only |
| 2026-11-30 | Step 7 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck` (now includes `tests/compat`), `pnpm test` | All pass; 24 files, 313 tests |
| 2026-11-30 | SDK compat | `pnpm test:compat` ×2 (official `openai` 7.65.0 vs real gateway + mock child processes) | 12/12 pass both runs (~13 s; 11 before review fixes); 0 node processes left; 0 `compat-%` tenants left |
| 2026-11-30 | SDK compat live | `pnpm test:compat:live` (Groq free tier, `groq/openai/gpt-oss-20b`) | 2/2 pass (non-stream + stream with usage), 7.8 s |
| 2026-11-30 | Step 8 all checks | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:compat` | All pass; 314 unit tests, 12 compat tests |
| 2026-11-30 | Compose smoke | `scripts/compose-smoke.sh` via Git Bash, isolated project `gk-mine`, empty `--env-file`, ports 18081/25433/26380 | Clean build and `up -d`: postgres, redis, mock-provider and gateway healthy; seed exited 0; `/readyz`, `/v1/models` and chat each 200; 0 `gk_` strings in output; isolated stack removed, default dev containers untouched. Images: gateway 266 MB, mock-provider 256 MB, both running as `node` (uid 1000). The implementer also verified a stream ending in `[DONE]`, a usage row, no `.env` in either image, and a graceful SIGTERM stop |
| — | CI | GitHub Actions | Not run yet (no remote) |
