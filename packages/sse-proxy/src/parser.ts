/**
 * Incremental parser for `text/event-stream` (WHATWG HTML, "Server-sent events").
 *
 * Network chunks can end anywhere: inside a UTF-8 sequence, between the CR and LF of a line
 * ending, or mid-field. The parser therefore decodes with a streaming TextDecoder and only
 * consumes complete lines. Each event keeps its `raw` source text so a proxy can forward it
 * byte-faithfully instead of re-serialising it.
 */

export const DEFAULT_MAX_EVENT_CHARS = 1024 * 1024;

export interface SseEvent {
  /** "data" for a block with data: lines; "control" for comment-only or id/retry-only blocks. */
  kind: 'data' | 'control';
  /** `data:` lines joined with "\n". */
  data: string;
  /** Value of the last `event:` field, if any. */
  event: string | undefined;
  /** Value of the last valid `id:` field, if any. */
  id: string | undefined;
  /** Reconnection time in ms from the last valid `retry:` field, if any. */
  retry: number | undefined;
  /** Original text of the event including comment lines and the terminating blank line. */
  raw: string;
}

export class SseEventTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`SSE event exceeds the ${limit} character limit`);
    this.name = 'SseEventTooLargeError';
    this.limit = limit;
  }
}

export interface SseParserOptions {
  /** Max size of one event (and of one unterminated line), in characters. Default 1 MiB. */
  maxEventChars?: number;
}

export class SseParser {
  readonly #decoder = new TextDecoder('utf-8'); // strips a leading BOM from byte input
  readonly #maxChars: number;
  #started = false;
  // Unconsumed text. Pieces without a line ending are only appended, never rescanned, so a long
  // unterminated line costs O(total) instead of O(total^2).
  #tail: string[] = [];
  #tailLen = 0;
  #tailHasCr = false; // tail is a lone CR whose LF (if any) has not arrived yet
  #raw = '';
  #sawLine = false;
  #data: string[] = [];
  #event: string | undefined;
  #id: string | undefined;
  #retry: number | undefined;

  constructor(options: SseParserOptions = {}) {
    this.#maxChars = options.maxEventChars ?? DEFAULT_MAX_EVENT_CHARS;
  }

  /** Feeds a network chunk and returns the events (data and control blocks) it completed. */
  feed(chunk: Uint8Array | string): SseEvent[] {
    let text: string;
    if (typeof chunk === 'string') {
      text = chunk;
      if (!this.#started && text.length > 0) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        this.#started = true;
      }
    } else {
      text = this.#decoder.decode(chunk, { stream: true });
    }
    return this.#push(text, false);
  }

  /**
   * Call at end of stream. A trailing CR counts as a line ending. Per the spec an event that
   * was never terminated by a blank line is discarded, not dispatched.
   */
  flush(): SseEvent[] {
    const events = this.#push(this.#decoder.decode(), true);
    this.#tail = [];
    this.#tailLen = 0;
    this.#tailHasCr = false;
    this.#reset();
    return events;
  }

  /** True while bytes of an unfinished event are buffered. */
  get hasPendingData(): boolean {
    return this.#raw.length > 0 || this.#tailLen > 0;
  }

  #push(text: string, eof: boolean): SseEvent[] {
    if (!eof && !this.#tailHasCr && !hasLineEnding(text)) {
      if (text.length > 0) {
        this.#tail.push(text);
        this.#tailLen += text.length;
      }
      this.#checkPending();
      return [];
    }
    const buf = this.#tail.length > 0 ? this.#tail.join('') + text : text;
    this.#tail = [];
    this.#tailLen = 0;
    this.#tailHasCr = false;
    const events = this.#drain(buf, eof);
    this.#checkPending();
    return events;
  }

  #checkPending(): void {
    if (this.#raw.length + this.#tailLen > this.#maxChars) {
      throw new SseEventTooLargeError(this.#maxChars);
    }
  }

  #reset(): void {
    this.#raw = '';
    this.#sawLine = false;
    this.#data = [];
    this.#event = undefined;
    this.#id = undefined;
    this.#retry = undefined;
  }

  #drain(buf: string, eof: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    let pos = 0;

    for (;;) {
      let end = -1;
      for (let i = pos; i < buf.length; i++) {
        const c = buf.charCodeAt(i);
        if (c === 10 || c === 13) {
          end = i;
          break;
        }
      }
      if (end === -1) break;

      let next = end + 1;
      if (buf.charCodeAt(end) === 13) {
        if (next === buf.length && !eof) break; // may be the first half of CRLF
        if (buf.charCodeAt(next) === 10) next++;
      }

      // Enforce the per-event limit on accumulated raw size before taking the line.
      if (this.#raw.length + (next - pos) > this.#maxChars) {
        throw new SseEventTooLargeError(this.#maxChars);
      }
      const line = buf.slice(pos, end);
      this.#raw += buf.slice(pos, next);
      pos = next;

      if (line === '') {
        const event = this.#dispatch();
        if (event) events.push(event);
      } else {
        this.#sawLine = true;
        this.#field(line);
      }
    }

    const rest = buf.slice(pos);
    if (rest.length > 0) {
      this.#tail.push(rest);
      this.#tailLen = rest.length;
      this.#tailHasCr = rest === '\r';
    }
    return events;
  }

  #field(line: string): void {
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (name) {
      case 'data':
        this.#data.push(value);
        break;
      case 'event':
        this.#event = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.#id = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.#retry = Number(value);
        break;
      default:
        break;
    }
  }

  #dispatch(): SseEvent | undefined {
    const hadData = this.#data.length > 0;
    const event: SseEvent = {
      kind: hadData ? 'data' : 'control',
      data: this.#data.join('\n'),
      event: this.#event,
      id: this.#id,
      retry: this.#retry,
      raw: this.#raw,
    };
    const hadLines = this.#sawLine;
    this.#reset();
    return hadLines ? event : undefined;
  }
}

function hasLineEnding(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) return true;
  }
  return false;
}
