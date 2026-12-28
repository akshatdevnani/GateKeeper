# Trade-offs

Summary of what each decision buys and what it costs. Full reasoning and rejected alternatives are in [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md).

## Decision matrix
| Decision | Benefit | Disadvantage | ADR |
|---|---|---|---|
| Modular monolith | No network hops between stages; one deploy | Module boundaries are self-enforced | 001 |
| Node.js + TS | Fluency; official SDK as test oracle | CPU work shares the event loop | 002 |
| Fastify | Low overhead, pino, plugins | SSE routes bypass most of it | 003 |
| Shallow zod on chat | Low CPU; forward-compatible with new OpenAI fields | Adapters must strip unknown params | 004 |
| Postgres + pgvector | One DB for everything; SQL analytics | Filtered HNSW pitfalls; slower analytics at scale | 005 |
| Plain SQL, no ORM | Full control; learning | Hand-maintained row types | 006 |
| One Lua script for limit + budget | Atomic across replicas, one RTT | Pessimistic reservations | 007 |
| Micro-dollars + snapshots | Exact money; stable history | Rounding rule to define | 008 |
| Hybrid Redis-down mode | Gateway stays up | Limits approximate during outage; extra code paths | 009 |
| Monthly partitions | Cheap retention; learning | Unique keys must include `ts`; partition upkeep | 010 |
| One hosted embedding model | Measurements transfer to prod | External call on hot path; dev needs a key | 011 |
| Caches on by default | Maximum savings and demo impact | Wrong-hit risk for personalised apps | 012 |
| Per-replica breaker | Simple, zero-latency | Replicas learn independently | 013 |
| Async usage writer | Off the hot path | ≤ ~1 s of rows lost on crash | 014 |
| Auth LRU 30 s | Near-zero auth cost | ≤ 30 s revocation delay | 015 |
| GitHub OAuth | No secrets in browser; no password storage | Setup per environment; rewrite needed | 016 |
| Free tiers, one region | $0; low RTT | Cold starts; 3 replicas only proven locally | 017 |
| Anthropic fixture-only | $0 | Translation never exercised live | 018 |
| Default `max_tokens` | Bounded reservations | Behaviour differs from raw OpenAI | 019 |

## Cross-cutting tensions
- **Latency vs safety.** Every guardrail and cache lookup adds to overhead. Rule: anything slow gets a timeout and a skip path, and is measured separately.
- **Availability vs cost control.** Hybrid Redis mode and fallbacks favour availability; reservations and budget blocks favour cost. Money limits never fail open entirely.
- **Hit rate vs correctness.** Lower similarity thresholds save more and are wrong more often. Report both numbers.
- **Simplicity vs learning goals.** Partitioning, a hand-written breaker and the Anthropic translation are partly chosen to learn; each has a cut-line position if time runs short.
