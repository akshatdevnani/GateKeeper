# system tests

Multi-process tests that need several real gateways sharing Postgres and Redis. Not part of `pnpm test`.

## How it works

`src/harness.ts` spawns the real `apps/gateway/src/main.ts` (1 to 3 replicas) and up to two real
`apps/mock-provider/src/main.ts` instances (`mock`, `mockb`) on port 0, with an explicit minimal env
(no inherited provider keys). Per test group it creates a throwaway database `gk_test_sys_*`
(dropped on teardown), one `internal` tenant and one key with the requested rpm/burst. Redis is
**DB index 15** (`redis://127.0.0.1:16379/15`); teardown deletes only that tenant's `gk:{t:<id>}:*`
keys. Nothing ever runs `FLUSHALL`. Children are reaped on teardown, on failed startup and on
process exit.

- `limits.system.test.ts`: 60 concurrent requests round-robin over 3 gateways with rpm 60 / burst 10:
  between 10 and `10 + ceil(elapsed seconds)` succeed, the rest are `429` with `retry-after` and
  `x-ratelimit-*`. Budget test: 40 concurrent requests against a 130 micro-dollar budget never push
  Postgres spend past budget + one reservation, and the Redis spend counter equals
  `SUM(cost_micros)` once usage rows have settled.
- `fallback.system.test.ts`: `mock` answers 503 (`MOCK_STATUS`), `mockb` is healthy. Covers fallback
  with `fallback=true` and `attempts > 1`, the breaker opening (`attempts = 1`, fast), also for
  `gk/cheap`, `x-gatekeeper-fallback: off` (502/503), streaming fallback before the first byte
  ending in `data: [DONE]`, and a chaos case that kills the `mock` process mid-test. Uses the official
  `openai` SDK for the non-stream and stream cases.

## Run

```powershell
docker compose up -d --wait postgres redis   # Postgres 15432, Redis 16379
pnpm test:system
```

Env overrides: `TEST_DATABASE_URL` (default `postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper`,
used to create and drop the throwaway database) and `TEST_REDIS_URL` (default DB 15). Files run
sequentially because they share Redis DB 15.
