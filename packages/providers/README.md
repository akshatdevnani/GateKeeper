# @gatekeeper/providers

Upstream LLM provider clients. For now: a minimal OpenAI-compatible chat client. Retries, the
circuit breaker and the Anthropic adapter arrive in Week 2.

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
