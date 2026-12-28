# @gatekeeper/sse-proxy

Building blocks for a streaming SSE proxy: an incremental `text/event-stream` parser and a
backpressure-aware writer. No runtime dependencies.

```ts
import { SseParser, createSseWriter, formatData } from '@gatekeeper/sse-proxy';

const parser = new SseParser(); // maxEventChars defaults to 1 MiB
for await (const chunk of upstreamBody) {
  for (const event of parser.feed(chunk)) {
    if (event.kind === 'data') await writer.write(event.raw); // forward byte-faithfully
  }
}
for (const event of parser.flush()) {
  // a CR-terminated final event is only completed here
}
```

## SseParser

- Follows the WHATWG spec: CRLF, LF and CR line endings, `:` comments, multi-line `data:` (joined
  with `\n`), `event`, `id`, `retry`, a leading BOM.
- Chunks may split anywhere, including inside a multi-byte UTF-8 character or between CR and LF.
- Each event has `raw`: its original text including the terminating blank line.
- `kind: 'data'` events carry `data:` lines. `kind: 'control'` events are blocks without any
  `data:` (comment-only heartbeats, `id`/`retry`-only); they have an empty `data` and a `raw` so a
  proxy can forward them. Stray blank lines produce nothing.
- Limits: an event (all its lines, including the terminating blank line) or an unterminated line
  larger than `maxEventChars` throws `SseEventTooLargeError`. The limit is checked on accumulated
  raw size before each line is taken, in `feed()` and `flush()`. Unterminated input is never
  rescanned, so feeding a long line in tiny pieces is linear.
- `flush()` at end of stream returns events completed by a trailing CR. An event not ended by a
  blank line is discarded, as the spec says; `hasPendingData` tells you whether that happened.

## SseWriter

`createSseWriter(writable)` returns `{ write(text), end(), closed }`. `write` resolves at once, or
after `drain` when the socket buffer was full. It rejects with `SseClosedError` once the client
has gone, so the caller can abort its upstream request. `formatData(obj | string)` builds
`data: …\n\n`.
