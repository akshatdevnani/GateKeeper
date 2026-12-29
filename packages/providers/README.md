# @gatekeeper/providers

Upstream LLM provider clients plus the resilience building blocks around them. Every adapter
implements `ProviderAdapter`: it takes an **OpenAI-format** body and returns an OpenAI-format
response, so the gateway never knows which wire protocol is behind a provider.

| Module                                    | Purpose                                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `http.ts`                                 | Shared JSON POST: timeouts, abort vs timeout, bounded error-body read, `Retry-After` parsing    |
| `openai-client.ts`                        | `OpenAICompatibleClient`: `chat()` and `embeddings()`, raw byte passthrough                     |
| `anthropic-translate.ts`                  | Pure OpenAI <-> Anthropic mapping (request, response, stream translator)                        |
| `anthropic-client.ts`                     | `AnthropicClient`: POST `/v1/messages`, re-serialises the result as OpenAI JSON / SSE           |
| `retry.ts`                                | `withRetries`: classification, backoff with full jitter, `Retry-After`, deadline, abortable     |
| `breaker.ts`                              | `CircuitBreaker`: closed / open / half-open with a single probe                                 |

```ts
const client = new OpenAICompatibleClient(
  { id: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey, models: [...], supportsIncludeUsage: true },
  { headersTimeoutMs: 30_000, totalTimeoutMs: 120_000 },
);
const result = await client.chat(body, { signal, stream: false });
if (!result.ok) throw result.error; // UpstreamError
const text = await readBodyText(result);
result.dispose();
```

- `chat()` POSTs to `${baseUrl}/chat/completions` with global `fetch` (keep-alive). The
  `Authorization` header is sent only when an `apiKey` is set; the key never appears in errors.
- `embeddings()` POSTs to `${baseUrl}/embeddings`, always non-stream, raw JSON passthrough.
- Failures are a typed `UpstreamError` with `kind`: `http` (with `status`, `retryAfter` seconds and
  the structured `upstreamMessage`, `upstreamType`, `upstreamCode` from the upstream JSON
  `error` object), `timeout`, `network` or `aborted` (the caller's signal fired). Only those
  string fields are extracted; raw body text is never used as a message. They are untrusted and
  must be sanitized before reaching a client or a log.
- The error body is read best-effort: at most 64 KiB and at most 2 s. If the read fails or stalls
  the known `status` and `retryAfter` are kept, no message is set and the body is cancelled.
- Timeouts: `headersTimeoutMs` until response headers; for non-stream calls `totalTimeoutMs` covers
  the whole call including `readBodyText`. For streams use `readWithIdleTimeout(result, idleMs)`,
  which fails with `timeout` when no chunk arrives within `idleMs`.
- Always call `result.dispose()` when done with the response (clears timers).

## Anthropic adapter (`AnthropicClient`)

Fixture-tested only (ADR-018, no key). Translation sits at the adapter boundary: the returned body
is OpenAI JSON (non-stream) or OpenAI SSE ending `data: [DONE]` (stream), re-serialised chunk by
chunk so TTFT is preserved. Trade-off: re-serialisation cost for Anthropic only.

Request mapping:

- `system` / `developer` messages -> top-level `system`, joined with `\n\n`.
- User/assistant content: text parts; `image_url` `data:` URL -> base64 image block, `http(s)` ->
  URL image block; any other part type -> local 400.
- Assistant `tool_calls` -> `tool_use` blocks (`input` = parsed `arguments`; invalid JSON -> local 400).
- `role: "tool"` -> `tool_result` block in a user turn. Consecutive tool messages and any
  consecutive same-role turns are merged (Anthropic requires alternation); `tool_result` blocks
  are ordered first within a user turn.
- `tools[].function` -> `{name, description, input_schema}` (default `{type:"object"}`).
- `tool_choice`: `auto` -> `{type:"auto"}`, `none` -> `{type:"none"}`, `required` -> `{type:"any"}`,
  `{function:{name}}` -> `{type:"tool", name}`; `parallel_tool_calls:false` ->
  `disable_parallel_tool_use:true`. Dropped when there are no tools (Anthropic rejects it).
- `max_completion_tokens` (preferred) / `max_tokens` -> `max_tokens` (fallback 1024: required upstream).
- `stop` -> `stop_sequences`; `temperature` clamped to [0, 1]; `top_p`; `user` -> `metadata.user_id`.
- **Dropped (silently):** `logprobs`, `top_logprobs`, `presence_penalty`, `frequency_penalty`,
  `logit_bias`, `seed`, `response_format` (JSON-schema validation is Week 3), `n`, `functions`,
  `function_call`, `modalities`, `audio`, `store`, `prediction`, `service_tier`. `stream_options` is
  consumed locally (it only controls the usage chunk). The list is exported as `DROPPED_OPENAI_PARAMS`.

Response mapping: text blocks concatenated into `content` (`null` if none); `tool_use` ->
`tool_calls`; thinking blocks dropped; `stop_reason` end_turn/stop_sequence/pause_turn -> `stop`,
max_tokens -> `length`, tool_use -> `tool_calls`, refusal -> `content_filter`. Usage:
`prompt_tokens = input + cache_read + cache_creation`, `prompt_tokens_details.cached_tokens = cache_read`.

Stream mapping: `message_start` -> role chunk; tool_use block -> `tool_calls[{index:k,id,name}]` with
`k` a **running tool index** (not the block index); `input_json_delta` -> argument fragments;
`message_delta` -> `finish_reason`; `message_stop` -> usage-only chunk (`choices: []`) only when
`stream_options.include_usage` was set (other chunks then carry `usage: null`), then `[DONE]`.
`ping` and thinking deltas are ignored. An `error` event becomes `data: {"error":{...}}` and ends the
stream without `[DONE]`; an upstream that closes without `message_stop` yields an
`upstream_stream_truncated` error event; invalid JSON in a data event ends the stream with an
`upstream_bad_event` error event (well-formed unknown event types are ignored). A `tool_use` that
streams no `input_json_delta` gets its initial `input` (or `{}`) emitted as arguments at
`content_block_stop`. The stream idle timeout (`streamIdleTimeoutMs`, default 30 s) applies to raw
upstream reads, so pings count as activity; the response is flagged `idleTimeoutManaged` and
`readWithIdleTimeout` does not time it again. HTTP failures (status 529 included) become `UpstreamError`
with `upstreamType` / `upstreamMessage`.

## Retries (`withRetries`)

`withRetries(attempt, policy, deadlineAtMs, { signal, now, random, sleep })` returns
`{ result, attempts }`. Defaults: 2 retries (3 attempts), base 200 ms, cap 2000 ms, full jitter
`random() * min(cap, base * 2^n)`.

- Retryable: `network`, `timeout`, HTTP 408, 409, 425, 429, 500, 502, 503, 504, 529.
- Never: 400, 401, 403, 404, 413, 422 and any other 4xx; `aborted` stops immediately.
- `Retry-After`: wait `max(jitter, retryAfter * 1000)`. If that wait would pass the deadline, the
  last error is returned instead. No attempt starts after the deadline.
- The sleep is abortable by the caller's signal.

## Circuit breaker (`CircuitBreaker`)

One per provider per replica, in memory. `const permit = breaker.tryAcquire(); if (!permit) skip; ...; breaker.record(permit, result)`.
Opens after `failureThreshold` (5) counted failures within `windowMs` (30 s); after `cooldownMs`
(15 s) exactly one probe permit is issued (`tryAcquire()` is `null` for everyone else). Only the
probe's permit can change half-open state: success closes it, failure re-opens it with a new
cooldown, a non-counting outcome only frees the probe slot. Results from permits issued in an
earlier state are ignored, except that failures still count while closed.
Counted failures: network, timeout, 429 and 5xx (incl. 529); 4xx and aborts are not counted.
`onStateChange` is for logging, `snapshot()` for tests/debug.
