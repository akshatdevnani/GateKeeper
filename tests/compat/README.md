# compat tests

Proves the official `openai` npm SDK (pinned in `package.json`) works against Gatekeeper by changing
only `baseURL` and `apiKey`.

## How it works

`src/harness.ts` spawns the real `apps/mock-provider/src/main.ts` and `apps/gateway/src/main.ts` as
child processes on free ports with an explicit, minimal env (no `--env-file`, no inherited
`GROQ_API_KEY`), waits for the bound port in the startup log and then `/readyz`, creates a
throwaway tenant and key, and on teardown first reaps the children (waiting for exit, forced kill as
fallback), then deletes the tenant's rows in one transaction (a cleanup failure is thrown). Child
output is printed if startup fails.

- `src/sdk.compat.test.ts`: models, non-stream, stream, `stream()` helper, abort, error classes,
  request-id echo, usage rows in Postgres. Uses `BODY_LIMIT_BYTES=65536` and
  `MOCK_CHUNK_DELAY_MS=50` (the gateway does not forward `x-mock-*` headers).
- `src/groq.live.test.ts`: opt-in smoke test against the Groq free tier (2 tiny requests).

## Run

```powershell
docker compose up -d --wait   # Postgres on 15432
pnpm test:compat              # mock-only; no API keys needed
pnpm test:compat:live         # loads .env (GROQ_API_KEY), sets GK_LIVE=1
```

Both suites use `TEST_DATABASE_URL` or the local docker default `postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper` (same as the gateway integration tests and CI). `DATABASE_URL` is never used, so the `.env` that `test:compat:live` loads cannot make the harness migrate or write to a real database. The children are started with `PORT=0` and the harness reads the bound port from their startup log line.
The root `pnpm test` does not run this package. Without `GK_LIVE=1` the live file skips.

Notes: aborting a raw SDK stream ends iteration silently; `client.chat.completions.stream()` throws
`APIUserAbortError`. Tests use `maxRetries: 0` (the SDK default of 2 would retry 429/5xx).
