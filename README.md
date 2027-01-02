# Gatekeeper

**A drop-in, OpenAI-compatible LLM gateway that keeps AI spend bounded, attributable and resilient. Apps change only their `baseURL`.**

[![CI](https://github.com/akshatdevnani/GateKeeper/actions/workflows/ci.yml/badge.svg)](https://github.com/akshatdevnani/GateKeeper/actions/workflows/ci.yml)
Live: https://gatekeeper-gateway-tdte.onrender.com (free tier: the first request after 15 minutes idle takes about a minute to wake it; API key required)

> Status: **Week 4 part 1 (dashboard, playground, `gk/auto`) and Week 3 built locally; Ship #2 pending Upstash, Ship #3 pending.** Week 1 (streaming proxy, hashed keys, usage and cost) is live on Render + Neon. Week 2 adds provider adapters, retries, circuit breakers, fallback, routing aliases, embeddings, and Redis rate limits and budgets. Week 3 adds the exact and semantic caches, PII masking, injection scoring and `response_format` validation; both run locally and in compose. The semantic cache needs `GEMINI_API_KEY` in production. The paraphrase evaluation (Gemini, 100 items, 200 queries) first gave an 11% paraphrase hit rate and 0% wrong hits at 0.92 through the OpenAI-compatible endpoint; with the native `SEMANTIC_SIMILARITY` task type (ADR-047) embeddings alone gave 10% wrong hits at 0.95 (an argument swap scores 0.9975), so ADR-048 adds an LLM judge on candidates: at the default 0.95 the eval gives an 81% hit rate with 0 wrong hits and 0% negative false hits (judge p50 149 ms). The dashboard and benchmarks come in Week 4.

## What it does
- Authenticates virtual API keys (`gk_…`) and maps them to tenants.
- Enforces per-key rate limits and per-tenant monthly $ budgets, correctly across replicas (Redis Lua, reserve then reconcile; falls back to local limits if Redis is down or unset).
- Routes through `gk/cheap`, `gk/fast`, `gk/smart` and `gk/auto` (prompt-complexity routing) aliases by cost, latency, capability and plan tier; retries with backoff and jitter, per-provider circuit breakers, and fails over to another provider before the first streamed byte.
- Providers: OpenAI-compatible (Groq, Gemini, Ollama, mock) and a native Anthropic adapter (fixture-tested only, no key). `POST /v1/embeddings` for embedding models.
- Masks PII and secrets (reversible per-request placeholders, restored in the answer, streams included) before prompts reach a provider, and scores prompt-injection attempts (`400 policy_violation` above the threshold).
- Caches answers per tenant: exact (Redis) and semantic (pgvector, 0.95 cosine candidates confirmed by an LLM judge); hits cost $0 and are replayed as SSE for streams. `x-gatekeeper-cache: hit|semantic|miss|bypass`. Validates `response_format` on non-stream answers (`502 response_format_violation`).
- Records tokens, cost, TTFT, latency and gateway overhead for every call, shown on a React dashboard (spend, latency, cache, errors, fallbacks, request log, health) and a public playground that animates each pipeline stage from the `x-gatekeeper-trace` header *(built locally in Week 4; not deployed yet)*.

## Documentation
| Doc | Purpose |
|---|---|
| [Requirements](docs/REQUIREMENTS.md) | Problem, users, functional and non-functional requirements |
| [Architecture](docs/ARCHITECTURE.md) | Components, request pipeline, failure handling |
| [Database design](docs/DATABASE_DESIGN.md) | Postgres schema, indexes, Redis keyspace |
| [API](docs/API_DOCUMENTATION.md) | Endpoints, headers, error codes |
| [Design decisions](docs/DESIGN_DECISIONS.md) | ADRs |
| [Trade-offs](docs/TRADEOFFS.md) | What each decision costs |
| [Testing](docs/TESTING.md) | Strategy and results |
| [Limitations](docs/LIMITATIONS.md) | What isn't done and why |
| [Implementation log](docs/IMPLEMENTATION_LOG.md) | Build history |
| [Interview prep](docs/INTERVIEW_PREP.md) | Questions and answers |

## Results
_No measurements yet._ Planned headline metrics: gateway overhead p50/p95, semantic-cache hit **and** wrong-hit rate, $ saved, availability gained by fallback, sustained RPS across 3 replicas.

## Quick start
No API keys and no `.env` needed. Requires Docker, **Docker Engine 28+ recommended**: older engines can leave ports published on `127.0.0.1` reachable from other hosts on the same layer-2 network, and this stack publishes Postgres, Redis and the gateway that way.

```powershell
docker compose up --build     # postgres, redis, mock-provider, gateway, then a one-shot seed
docker compose logs seed      # prints your API key (gk_...), shown once
```

The gateway listens on `http://127.0.0.1:8080` and serves the `mock/*` models from the bundled mock-provider. Every `docker compose up` runs `seed` again and prints a **new** key for the `local-dev` tenant; old keys keep working.

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $GK_KEY" -H "Content-Type: application/json" \
  -d '{"model":"mock/mock-small","messages":[{"role":"user","content":"hello"}]}'
```

```ts
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:8080/v1', apiKey: process.env.GK_KEY });
const res = await client.chat.completions.create({
  model: 'mock/mock-small',
  messages: [{ role: 'user', content: 'hello' }],
});
```

Notes:
- Compose reads `.env` in this folder for variable interpolation. A `GROQ_API_KEY` (or `ADMIN_TOKEN`) there is passed to the gateway, so Groq models appear: opt-in. Empty or unset means mock only. `GEMINI_API_KEY` works the same way and adds the Gemini chat and embedding models.
- `REDIS_URL` enables the shared Redis limiter (compose sets it for the local Redis). Without it the gateway runs per-replica local limits (`GATEWAY_REPLICAS` divides them) and `/readyz` reports `redis: disabled`.
- Host ports are overridable: `GK_GATEWAY_PORT` (8080), `GK_POSTGRES_PORT` (15432), `GK_REDIS_PORT` (16379).
- Only the databases (for `pnpm dev` / `pnpm test`): `docker compose up -d postgres redis`.
- Stop with `docker compose down` (data kept in the `pgdata` volume; `down -v` wipes it).
- Smoke test of this flow (also run in CI): `bash scripts/compose-smoke.sh`.

### Dashboard and playground (local, from source)
Not part of `docker compose up` (see [LIMITATIONS](docs/LIMITATIONS.md)). Needs Node 26 and pnpm (`pnpm install`), plus the databases: `docker compose up -d --wait postgres redis`.

```powershell
pnpm db:seed          # prints a local key and DEMO_API_KEY=gk_... (once)
$env:NODE_ENV='development'; $env:SESSION_SECRET='<32+ random characters>'
$env:ADMIN_DEV_LOGIN='you'; $env:DASHBOARD_URL='http://localhost:5173'
$env:DEMO_API_KEY='<the DEMO_API_KEY printed by the seed>'
pnpm --filter @gatekeeper/mock-provider dev     # terminal 1, :4010
pnpm --filter @gatekeeper/gateway dev           # terminal 2, :8080 (DATABASE_URL, REDIS_URL and the mock provider as in apps/gateway/README.md)
pnpm --filter @gatekeeper/dashboard dev         # terminal 3, http://localhost:5173
```

Open `http://localhost:5173`: the playground works without login (Turnstile is skipped outside production), and `/api/auth/login` signs you in as `ADMIN_DEV_LOGIN` for the admin pages. The Vite dev server proxies `/api` to the gateway; if port 8080 is taken, run the gateway on another port and set `GATEWAY_URL` (default `http://127.0.0.1:8080`) for the dashboard process. `ADMIN_DEV_LOGIN` is refused unless `NODE_ENV=development`. Production login uses GitHub OAuth (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ADMIN_GITHUB_LOGINS`); see `.env.example` and [apps/dashboard/README.md](apps/dashboard/README.md).
## Deploy your own (Render + Neon)
Production runs one gateway on Render's free tier with Neon Postgres, both in US East ([ADR-028](docs/DESIGN_DECISIONS.md)). Providers: Groq only until `GEMINI_API_KEY` is set. Optional for Ship #2: set `GEMINI_API_KEY` for Gemini chat and embeddings, and `REDIS_URL` to an Upstash `rediss://` URL for the shared limiter (both are `sync: false` in `render.yaml`; leave `REDIS_URL` empty to run local limits on the single replica). Add a price row first for any new model (migration 0004 covers the defaults).

1. **Neon:** create a project in AWS `us-east-1`. Copy the **direct** connection string (the host has no `-pooler`; the pooler breaks advisory locks and startup parameters). Make it end in `?sslmode=verify-full` (drop `channel_binding=require`; `pg` ignores it).
2. **Render:** New → Blueprint → select this repo, which creates a **fresh** `gatekeeper-gateway` (free, virginia, Docker, health check `/healthz`, deploys only after CI checks pass). Enter the two prompted secrets: `DATABASE_URL` (the Neon string) and `GROQ_API_KEY`. Migrations run at boot. If a `gatekeeper-gateway` service already exists, first delete `ADMIN_TOKEN`, `MOCK_BASE_URL` and `OLLAMA_BASE_URL` from it: a Blueprint sync keeps env vars it doesn't mention.
3. **Tenants and keys:** the admin API is off in production (`ADMIN_TOKEN` is not set), so use the CLI locally against Neon. Wait for the first successful deploy (it applies the migrations), or run `pnpm db:migrate` yourself with the variable below set.
   ```powershell
   $env:DATABASE_URL = '<neon direct url>'
   pnpm admin tenant:create --name prod --plan free --budget-usd 5   # prints the tenant UUID
   pnpm admin key:create --tenant <uuid> --rpm 60 --burst 10 --name first   # prints the gk_ key once
   Remove-Item Env:DATABASE_URL
   ```
   Pick the plan, budget, rpm and burst to suit. Then verify: `curl https://<app>.onrender.com/v1/models -H "Authorization: Bearer gk_..."`.
4. **Check:** `curl https://<your-service>.onrender.com/healthz`. After 15 minutes idle the free instance sleeps and the first request takes about a minute.
