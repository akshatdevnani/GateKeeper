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
One Lua script does refill, check and decrement atomically in Redis, using Redis `TIME` instead of each replica's clock. No read-modify-write race is possible because Redis runs a script without interleaving. _(Add: test setup and result.)_

**How do you stop 100 concurrent requests from overspending a budget?**
Reserve the maximum possible cost (prompt estimate + `max_tokens` × price) in the same atomic script, then reconcile with the real cost. Overspend is bounded by in-flight reservations.

**Why can't you fall back mid-stream?**
The client already has part of an answer from model A; model B can't continue it coherently. So fallback is allowed only before the first byte; afterwards we send an error event.

**What happens when Redis goes down?**
Hybrid mode: each replica limits locally at a conservative rate, caches are skipped, and deltas are replayed later. Trade-off: availability over exactness, but spend is still bounded.

**How do you know the semantic cache isn't returning wrong answers?**
A labelled paraphrase set with "near but different" negatives; I report wrong-hit rate next to hit rate at three thresholds. _(Add: numbers and a real wrong hit.)_

**Why partition the usage table?**
Append-only, fastest-growing table; dropping a month is O(1) retention. Cost: unique constraints must include `ts`, so idempotency uses `(request_id, ts)` with `ts` fixed at request start.

**Why store money as integer micro-dollars?**
Floats drift; integers are exact and fast in both JS and SQL. Cost is snapshotted per row so price changes never rewrite history.

**How is PII handled in streams?**
Placeholders are restored through a small rolling buffer so a placeholder split across chunks is still restored, without holding back the stream.

**What would you change at 100× scale?**
_(To write after load testing: likely Redis Cluster, rollup tables / ClickHouse for analytics, shared breaker state, worker threads for guardrails, possibly Go for the proxy core.)_
