# Database design

Postgres (pgvector image locally, Neon in prod) is the **source of truth**. Redis holds live counters and the exact cache; if a Redis counter is missing it's rebuilt from Postgres. Money is always integer **micro-dollars** (`bigint`); timestamps are `timestamptz` in UTC.

> Status: implemented in `db/migrations/0001_init.sql` (tenants, api_keys, model_prices, usage) and `0005_semantic_cache.sql` (`semantic_cache`). Applied migrations are tracked in `schema_migrations(version, name, checksum, applied_at)` (checksum = SHA-256 of the LF-normalised file). `usage` partitions are named `usage_yYYYYmMM` (UTC month boundaries) and are created idempotently by `gk_ensure_usage_partitions(months_ahead)`, called by the migration, at boot (after migrating or verifying, under the same `pg_try_advisory_lock` as the daily job) and every 24 h, and by the CLIs; rows already in `usage_default` for a missing month are moved into the new partition before it is attached; `usage_default` catches anything else. If a table below differs from the SQL file, the SQL wins.

## Relationships
```mermaid
erDiagram
  tenants ||--o{ api_keys : has
  tenants ||--o{ usage : incurs
  api_keys ||--o{ usage : "made by"
  tenants ||--o{ semantic_cache : owns
  model_prices ||..o{ usage : "priced by (lookup, cost snapshotted)"
```

## Tables
### tenants
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| name | text NOT NULL | |
| plan | text NOT NULL | `free` · `pro` · `demo` · `internal` (CHECK) |
| monthly_budget_micros | bigint NOT NULL | ≥ 0 |
| prompt_logging | bool NOT NULL DEFAULT false | opt-in, always PII-masked |
| cache_exact | bool NOT NULL DEFAULT true | ADR-012 |
| cache_semantic | bool NOT NULL DEFAULT true | ADR-012 |
| created_at | timestamptz NOT NULL DEFAULT now() | |
| disabled_at | timestamptz NULL | |

### api_keys
| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| tenant_id | uuid FK → tenants ON DELETE RESTRICT | |
| key_hash | bytea UNIQUE NOT NULL | SHA-256 of the raw key |
| prefix | text NOT NULL | first 8 chars, for display |
| name | text | |
| rpm, burst | int NOT NULL | token-bucket params |
| debug_trace | bool NOT NULL DEFAULT false | demo/admin keys only |
| revoked_at, last_used_at | timestamptz NULL | `last_used_at` updated in batches, not per request |
| created_at | timestamptz NOT NULL | |

Index: `(tenant_id)`.

### model_prices
| Column | Type |
|---|---|
| provider, model | text |
| input_micros_per_mtok, output_micros_per_mtok, cached_input_micros_per_mtok | bigint |
| effective_from | timestamptz |

Migration `0002_seed_model_prices.sql` seeds list prices (Groq gpt-oss-20b/120b, fake `mock-small`/`mock-large`, free `ollama/llama3.2`) dated 2026-01-01; later changes are new dated rows via `pnpm admin price:set` (ADR-025). `model` is the upstream model name (no provider prefix).

Migration `0004_week2_prices.sql` (`ON CONFLICT DO NOTHING`, micro-dollars per Mtok: input / output / cached input) adds the Week 2 catalogue, all dated 2026-01-01 unless noted:

| Provider / model | Input | Output | Cached input |
|---|---|---|---|
| `gemini/gemini-3.1-flash-lite` | 250000 | 1500000 | 25000 |
| `gemini/gemini-3.8-flash` | 750000 | 3750000 | 75000 |
| `gemini/gemini-3.8-flash` from 2027-01-01T00:00:00Z | 1500000 | 7500000 | 150000 |
| `gemini/gemini-embedding-001` | 150000 | 0 | 0 |
| `anthropic/claude-haiku-5-5` | 100000 | 500000 | 10000 |
| `anthropic/claude-sonnet-5-6` | 2000000 | 10000000 | 100000 |
| `mockb/mock-small` | 1000000 | 2000000 | 500000 |
| `mockb/mock-large` | 5000000 | 10000000 | 2500000 |
| `mock/mock-embed` | 100000 | 0 | 0 |
| `ollama/nomic-embed-text` | 0 | 0 | 0 |

The boot price guard also covers embedding models. The gateway and routing read these prices (`gk/cheap` sorts by input + output) and the budget reserve uses them.

PK `(provider, model, effective_from)`; migration 0003 adds `CHECK (effective_from = date_trunc('milliseconds', effective_from))` because the price book and CLI hold JS `Date`s (the CLI rejects more than 3 fractional digits). Price for a request = latest row with `effective_from <= ts`; held in memory and refreshed periodically. Every routable model must have a price, checked at boot.

### usage (range-partitioned by month on `ts`)
| Column | Type | Notes |
|---|---|---|
| id | bigint identity | |
| ts | timestamptz NOT NULL | fixed by the gateway after auth, before the body is read |
| tenant_id, key_id | uuid FK | |
| row_uid | uuid NOT NULL | server-generated per request (migration 0003); the idempotency key with `ts` |
| request_id | text NOT NULL | correlation id (may be caller-supplied, so not unique) |
| provider, model, route | text | `route` = alias requested |
| input_tokens, output_tokens, cached_input_tokens | int | provider-reported when available |
| usage_estimated | bool | true if the provider sent no usage |
| cost_micros | bigint NOT NULL | **snapshot**, never recomputed; kept as a bigint end to end (clamped to 2^63-1 with a warning, never 0) |
| ttft_ms, latency_ms, overhead_ms | int | |
| status | int | HTTP status sent (see below) |
| cache | text | `hit` · `semantic` · `miss` · `bypass` |
| fallback | bool | |
| attempts | smallint | |
| client_aborted | bool | |
| error_code | text | |

- `model` = upstream model name; `route` = the public model id the client asked for (e.g. `groq/openai/gpt-oss-20b`); `provider` is null when the request was rejected before a model resolved (400/404). `status` = HTTP status sent (a stream that fails or is aborted after the 200 was committed keeps 200; `error_code` and `client_aborted` tell the story). `usage_estimated = true` means tokens are `ceil(chars/4)` estimates (abort or failure mid-stream, or no usage chunk); `cache` is null until caching exists. One row per authenticated request; pre-auth 401s are not recorded (ADR-025).
- PK `(id, ts)`, `UNIQUE (row_uid, ts)`: Postgres requires the partition key in unique constraints. `request_id` can be supplied by the caller, so it is not unique; the gateway generates `row_uid` once per request and inserts with `ON CONFLICT DO NOTHING`, which then only de-duplicates genuine retries of the same row (migration 0003 replaced the original `UNIQUE (request_id, ts)`; see the note in [ADR-010](DESIGN_DECISIONS.md#adr-010-partition-usage-by-month-from-day-one)).
- Indexes: `(tenant_id, ts)`, `(request_id)` (lookups), BRIN `(ts)`.
- `estimated` tokens are only produced when generated output was actually observed (a content, reasoning or tool-call delta); a role-only chunk followed by a failure leaves tokens null and cost 0.
- Partitions: the migration creates the current month + 3 ahead + a `DEFAULT` partition. The gateway runs an idempotent `ensure_partitions()` at boot and daily, guarded by a Postgres advisory lock so only one replica does it. Retention = `DROP` old partitions.

### semantic_cache
Migration `0005_semantic_cache.sql` (`CREATE EXTENSION IF NOT EXISTS vector`; needs pgvector ≥ 0.8). Implemented in `packages/semcache`; rationale in [ADR-035](DESIGN_DECISIONS.md). Since ADR-048 (migration `0006_semantic_cache_prompt_text.sql`) the embedded text is stored in `prompt_text` so a judge can verify candidates.

| Column | Type | Notes |
|---|---|---|
| id | bigint GENERATED ALWAYS AS IDENTITY PK | |
| tenant_id | uuid NOT NULL FK → tenants, `ON DELETE CASCADE` | every query is scoped by it |
| model | text NOT NULL | public model id that served the answer |
| context_hash | bytea NOT NULL, `CHECK (octet_length = 32)` | SHA-256 of the canonical request without the user message: system/developer prompt, sampling params, `response_format`, `max_tokens`. Replaces the planned `sys_hash`. |
| embedding_model | text NOT NULL | ADR-011; a model change simply misses |
| embedding | vector(768) NOT NULL | fixed dimension; changing the model means a new column + re-embedding |
| prompt_text | text NULL | exactly what `semanticInput()` embeds (system context is excluded; it is in `context_hash`). PII-free by construction: PII prompts skip the semantic cache (ADR-012). NULL on rows written before 0006: they cannot be verified and never hit (`unverifiable`); they expire by TTL. Never logged or returned to clients (ADR-048). |
| response | jsonb NOT NULL | `CacheEntry` v1 (masked content, finish reason `stop`, original token counts, provider, public model); zod-validated on read |
| hits | int NOT NULL DEFAULT 0 | incremented in the background on a hit |
| created_at | timestamptz NOT NULL DEFAULT now() | |
| expires_at | timestamptz NOT NULL | now + `SEMCACHE_TTL_S` (7 days) |

`prompt_text` plays the role of the originally planned `masked_prompt`.

Indexes: HNSW `semantic_cache_embedding_idx (embedding vector_cosine_ops)`, btree `semantic_cache_scope_idx (tenant_id, model, context_hash, embedding_model)`, btree `semantic_cache_expires_idx (expires_at)`.
Lookup: `tenant_id`, `model`, `context_hash`, `embedding_model` equal, `expires_at > now()`, no distance cap in SQL since ADR-047 (the threshold is applied in TypeScript so a miss can report the nearest similarity); `ORDER BY embedding <=> $q LIMIT 10` in a `MATERIALIZED` CTE, then an exact re-sort and `LIMIT 1`. Expired rows are purged daily in batches of 1000.
**Pitfall:** HNSW filters after the approximate search, so strict tenant/model filters can return zero rows even when matches exist. Each lookup runs in a transaction with `SET LOCAL hnsw.iterative_scan = relaxed_order`, `hnsw.ef_search = 100` and a `statement_timeout` (the 100 ms lookup deadline); covered by an integration test with 300 nearer rows of another tenant.

## Week 4 part 1: no migration, new read paths
The dashboard and playground add **no table, column or migration**. Everything is computed from existing tables (ADR-045):
- **Stats** (`/api/stats/*`, `/api/public/stats/*`) are aggregates over `usage` filtered by `ts >= from AND ts < to` (default 7 days, at most 92), optionally `tenant_id`. The planner uses the month partitions (partition pruning on `ts`) plus the `(tenant_id, ts)` index when a tenant is given and the BRIN `(ts)` index otherwise. `percentile_cont` gives p50/p95; `date_trunc(..., 'UTC')` buckets the timeseries. No rollup tables: at this scale a 92-day scan is cheap, and rollups would add a second source of truth.
- **Failure predicate** (shared by every query): `status >= 400 OR (error_code IS NOT NULL AND error_code <> 'client_closed_request')`.
- **`saved_micros`:** for `cache IN ('hit','semantic')` rows, a `LATERAL` lookup of the latest `model_prices` row with `effective_from <= ts` for the row's provider and model, `ceil` per row (like billing), 0 when no price exists.
- **Request log** (`/api/usage`) is keyset-paginated on `(ts DESC, id DESC)`; the cursor is `"<iso ts>|<id>"`. It joins `tenants` and `api_keys` only for the display name and key prefix; prompts are never stored in `usage`.
- **Seed:** `pnpm db:seed` now also creates a `demo` tenant (plan `demo`, `monthly_budget_micros` 5 000 000 = $5/month) with the key `seed-playground` (rpm 60, burst 20, `debug_trace = true`) and prints it as `DEMO_API_KEY=gk_…`; the gateway refuses to use a `DEMO_API_KEY` that does not belong to a `demo`-plan `debug_trace` key.
- **Redis:** the playground window counters (`gk:ipw:*`, above) are the only new keys. Sessions are stateless signed cookies, so nothing is stored for them.
## Redis keyspace
`{…}` is a hash tag: keys used by the same Lua script share a slot, so the script stays valid on a cluster.

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `gk:{t:<tenant>}:rl:<key_id>` | hash `{tokens, ts_ms}`; `tokens` in fixed-point units (1 token = 60000) | time to full refill + 1 s, minimum 60 s | token bucket |
| `gk:{t:<tenant>}:spend:<yyyymm>` | integer string (micro-dollars, reserved + settled) | ≈ 35 days | monthly budget counter; month from the request-start UTC timestamp |
| `gk:{<scope>}:sw:<name>` | hash `{w, cur, prev}` | 2 × window | sliding-window counter (implemented, wired in Week 4) |
| `gk:{t:<tenant>}:c:<sha256>` | string (JSON `CacheEntry` v1, not compressed; ≤ `CACHE_MAX_ENTRY_BYTES`) | `CACHE_EXACT_TTL_S` (24 h) | exact cache; the hash covers the raw canonical request + tenant + resolved model + masking mode (ADR-034) |
| `gk:ipw:<name>:<key>:<window>` | integer counter (`INCR` + `PEXPIRE`) | 2 × window (120 s) | fixed-window limits for the playground: `pg-chat` keyed by the playground session id from the `gk_play` cookie, `pg-session` keyed by a hash of the client IP; `<window>` = epoch-minute; per-replica in-memory map when Redis is down (ADR-046) |
| `gk:sf:<sha256>` | string | request deadline | optional singleflight lock (**not implemented**) |

A missing `spend` key is never created from a delta: `admit.lua` returns `missing_spend`, the gateway rebuilds it with `SELECT COALESCE(SUM(cost_micros),0) FROM usage` for the tenant and month and seeds it with `SET NX EX`, then retries once (ADR-033). Tenant and key ids may not contain braces or whitespace. Scripts read time with Redis `TIME`.
