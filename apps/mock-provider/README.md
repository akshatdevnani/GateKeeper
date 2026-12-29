# mock-provider

A fake OpenAI-compatible server so Gatekeeper can be developed, tested and benchmarked at $0 with
fully controllable behaviour. No tests may call a real paid API; they call this instead.

```powershell
pnpm --filter @gatekeeper/mock-provider start   # http://127.0.0.1:4010
```

## Endpoints

- `POST /v1/chat/completions` (stream and non-stream)
- `POST /v1/embeddings`: deterministic unit vectors (default 768 dims; `dimensions` and
  `encoding_format` honoured); models from `MOCK_EMBEDDING_MODELS`; same fault knobs as chat
- `GET /v1/models`
- `GET /_mock/stats` → `{requests, completed, aborted, errors}`; `POST /_mock/stats/reset` → 204

Errors use the OpenAI shape `{"error":{"message","type","param","code"}}`.

## Environment (all optional; see `.env.example`)

`MOCK_HOST` (127.0.0.1), `MOCK_PORT` (4010), `MOCK_API_KEY` (require bearer token),
`MOCK_MODELS` (`mock-small,mock-large`), `MOCK_EMBEDDING_MODELS` (`mock-embed`),
`MOCK_LATENCY_MS`, `MOCK_CHUNK_DELAY_MS`,
`MOCK_STATUS` (whole instance returns this error).

## Per-request headers (override env)

| Header                         | Effect                                                        |
| ------------------------------ | ------------------------------------------------------------- |
| `x-mock-latency-ms`            | Delay before first byte (also before errors); max 2147483647  |
| `x-mock-chunk-delay-ms`        | Delay between stream chunks; max 2147483647                   |
| `x-mock-chunks`                | Number of reply words (cycles a fixed word list); 1-10000     |
| `x-mock-status`                | Return error 400/401/429/500/502/503                          |
| `x-mock-retry-after`           | `retry-after` seconds on the forced error                     |
| `x-mock-hang`                  | `1`/`true`: never respond until the client disconnects        |
| `x-mock-fail-after-chunks`     | Stream: role chunk + N content chunks, then kill the socket   |
|                                | (content chunks only; never a `finish_reason`/usage frame)    |
|                                | Non-stream: kill the socket without responding                |
| `x-mock-omit-usage`            | `1`/`true`: no `usage` (non-stream) / no usage chunk (stream) |

## Deterministic content

The reply is `Mock reply to: ` + the first 12 words of the last user message. One reply word = one
completion token = one stream chunk. `prompt_tokens = max(1, ceil(chars / 4))`. `max_tokens` cuts
the reply and sets `finish_reason: "length"`.

Limits: `x-mock-chunks` is capped at 10000 and delays (`x-mock-latency-ms`, `x-mock-chunk-delay-ms`,
`MOCK_LATENCY_MS`, `MOCK_CHUNK_DELAY_MS`) at 2147483647 ms (Node's timer maximum). Values above a cap
are rejected (400 `invalid_header`; env values fail at startup).

`x-mock-fail-after-chunks` counts content chunks only (the role frame is free). If the reply has fewer
content chunks than N, the connection is still dropped before any `finish_reason` or usage frame, so a
fault stream never looks complete. Request bodies must be valid UTF-8 (else 400 `invalid_body`).
