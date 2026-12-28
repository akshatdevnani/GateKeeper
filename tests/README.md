# System tests

Tests that need the **whole system running together** (gateway + mock-provider + Redis + Postgres) and therefore don't belong to any single package. Unit and package-level tests live next to their code in `apps/*` and `packages/*`.

Implemented:
- `compat/` — the official `openai` npm SDK works by changing only `baseURL` and the key. Run it with `pnpm test:compat` (needs `docker compose up -d`); see [compat/README.md](compat/README.md). It is not part of `pnpm test`.

Planned:
- `replicas/` — 3 gateway instances share one rate limit and budget without over-admitting.
- `chaos/` — a mock-provider outage triggers fallback; fallback never happens after the first byte.

Rule: no test may call a real paid API. See [docs/TESTING.md](../docs/TESTING.md).
