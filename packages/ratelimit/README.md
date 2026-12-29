# @gatekeeper/ratelimit

Redis-backed rate limiting and budget reservation for the gateway. Internal workspace package, no imports from `apps/`.

## What is in it

| Piece                            | Purpose                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `admit.lua` / `limiter.admit`    | Token bucket **and** monthly budget reservation in one atomic step                                                 |
| `reconcile.lua` / `reconcile`    | Settles a reservation: applies `actual - reserved` (negative releases)                                             |
| `slidingWindow.lua`              | Sliding-window counter (per-IP demo limit, wired in Week 4)                                                        |
| `LocalBucket`                    | In-memory bucket with the same semantics, for Redis-down mode (ADR-009) and unit tests                             |
| `bucketKey`, `spendKey`, `monthOf` | Key layout helpers                                                                                                 |

```ts
import { Redis } from 'ioredis';
import { createRateLimiter, monthOf } from '@gatekeeper/ratelimit';

const limiter = createRateLimiter(new Redis(process.env.REDIS_URL));
const r = await limiter.admit({
  tenantId, keyId, month: monthOf(new Date()),
  rpm: 60, burst: 10, reserveMicros: 1500n, budgetMicros: 5_000_000n,
});
if (r.status === 'missing_spend') {
  // rebuild from Postgres, then: await limiter.seedSpend(tenantId, month, spent); retry once
}
// ... later, when the real cost is known:
await limiter.reconcile(tenantId, month, actualMicros - 1500n);
```

## Why ioredis

It is the Redis client chosen in `AGENTS.md`. It has first-class `defineCommand` (the script is loaded once and then
invoked with `EVALSHA`, falling back to `EVAL` on `NOSCRIPT`), and it handles TLS (`rediss://`) for Upstash. The
alternative, `node-redis`, would work too but gives no benefit here and the gateway would have to switch clients.

## Algorithm

**Token bucket.** Capacity = `burst` tokens, state = hash `{tokens, ts_ms}`. It is **fixed point**: 1 token = 60000
integer units, and a refill is exactly `elapsed_ms * rpm` units, so with integer `rpm`, `burst` and `cost` nothing is ever
rounded and `LocalBucket` behaves identically (boundary: 1 rpm, burst 2 admits at 0 ms and 2 ms, and again at exactly
60000 ms). The saved timestamp is `max(previous, now)`, so a clock stepping backwards never credits the same time twice.
A request costs `cost` tokens (default 1). Refill is computed lazily on each call; nothing runs in the
background. A missing bucket is a full bucket.

**Budget reservation.** The spend counter holds the month's integer micro-dollars (reserved + settled). The gateway
reserves the _estimated maximum_ cost up front; `spent + reserve > budget` denies. After the call, `reconcile` applies
`actual - reserved`.

**One script, check order.** `admit.lua` does, atomically:

1. validate every argument (integers, TTLs positive) and the stored spend/bucket, and check `spent + reserve` stays within
   ±(2^53-1) — **no write has happened yet, so any error leaves Redis untouched**;
2. spend key missing → return `missing_spend` and change nothing;
3. refill the bucket; `tokens < cost` → deny `rate`;
4. `spent + reserve > budget` → deny `budget`;
5. only now, all the writes: `HSET`, `PEXPIRE`, `INCRBY`, `EXPIRE` (nothing left that can fail).

Because writes happen only when _both_ checks pass, a rate-limited request never burns budget and a budget-denied
request never burns a token. Redis runs scripts single-threaded, so concurrent replicas cannot over-admit
(tests: 200 parallel admits on burst 10 → exactly 10; 50 reserves of 30 on budget 1000 → exactly 33, spend 990).

**Server time.** The script reads `redis.call('TIME')`, so replicas with skewed clocks cannot disagree.

### Return contract

`admit.lua` returns `{ code, reason, remaining, retry_after_ms, reset_ms, spent_after }`:

| code | reason          | meaning                                                                                           |
| ---- | --------------- | ------------------------------------------------------------------------------------------------- |
| 1    | `ok`            | allowed; `remaining` = tokens left (floor), `reset_ms` = time until the bucket is full, `spent_after` = new spend |
| 0    | `rate`          | denied; `retry_after_ms` = time until `cost` tokens exist                                         |
| 0    | `budget`        | denied; `retry_after_ms` = 0 (caller waits for the next month); `spent_after` = current spend      |
| -1   | `missing_spend` | nothing changed; caller rebuilds the counter from Postgres via `seedSpend` (`SET NX EX`), retries once |

The TypeScript `AdmitResult` is the parsed form: `{status:'allowed'|'denied'|'missing_spend', ...}` with money as `bigint`.

`reconcile.lua` takes the delta as a decimal string, applies it with `INCRBY`, and returns the new spend as a **decimal string**
(parsed with `BigInt`, no double round-trip), or **nil** (TS: `null`) when the key is missing, so a real balance of `-1` is not
confused with "missing". It checks that the stored value and the result stay within ±(2^53-1) before writing. It deliberately
does not create the key from a bare delta: the Postgres rebuild already includes the usage row, so creating it here would
corrupt the value. (The design said plain `INCRBY`; this small script is the safe variant.)

### Sliding-window counter

One hash per limiter `{w, cur, prev}` where `w` is the fixed-window index. The effective count is
`prev * (1 - position_in_window) + cur`; a request is allowed when `count + cost <= limit`. This approximates a true sliding
window with O(1) memory and no per-request entries (fixed windows allow 2x bursts at boundaries; the sliding log is exact but
O(requests)). `retry_after_ms` is a hint: the earliest moment worth retrying, bounded by the window end.

## Key layout

| Key                                  | Type          | TTL                                                  |
| ------------------------------------ | ------------- | ---------------------------------------------------- |
| `gk:{t:<tenant>}:rl:<keyId>`         | hash `tokens`, `ts_ms` | time to full refill + 1 s, at least 60 s     |
| `gk:{t:<tenant>}:spend:<YYYYMM>`     | integer micros | ~35 days (set when missing a TTL)                   |
| `gk:{<scope>}:sw:<name>`             | hash `w`, `cur`, `prev` | 2 x window                                 |

The `{t:<tenant>}` hash tag puts a tenant's bucket and spend keys in the same Redis Cluster slot, so the two-key script is
cluster-safe. Tenant/key ids may not contain braces or whitespace.

## Trade-offs and limits

- **Lua numbers are doubles.** Micro-dollars and token units are exact below 2^53 (about $9e9); both Lua and TS reject
  larger values (`burst` and `cost` are capped at 2^53/60000) instead of losing precision.
- **Reserve-then-reconcile** over-holds budget while a request is in flight; concurrent requests can be denied even though
  the final spend would have fit. The alternative (charge after the fact) can overshoot the budget by the in-flight total.
- **Integer `rpm`** is required (fractional rates would reintroduce rounding); express 0.5 rpm as a different unit upstream.
- **Sliding-window** is an approximation (assumes the previous window was evenly distributed).
- **Redis down** is not handled here: calls reject and the gateway falls back to `LocalBucket` (ADR-009).
- A bucket whose `cost > burst` can never be admitted.

## Tests

Integration tests need Redis (`docker compose up -d --wait postgres redis`, `redis://127.0.0.1:16379`). They use DB 15 and
a unique tenant per test, delete only their own keys, and never flush. Override with `TEST_REDIS_URL`. When Redis is
unreachable the Redis suite is **skipped with a warning** (the `LocalBucket` tests still run).
