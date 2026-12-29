/**
 * One chat attempt against one candidate model, and the helpers that define when an attempt has
 * succeeded. Extracted from the route so `chat.ts` stays a readable pipeline (ADR-030).
 *
 * Non-stream: the attempt covers the whole call, including reading and JSON-checking the body,
 * so a provider that returns garbage is retried or failed over like one that returns a 503.
 *
 * Stream: the attempt covers the call plus reading upstream events until the first one that is
 * *client-visible* (a content chunk, `[DONE]`, or a usage chunk the client asked for). Events
 * read before that point are handed back as `pending` and replayed by the caller; nothing has
 * been written to the client, so a failure before the commit point can still be retried or
 * failed over. After it the stream belongs to the client and there is no going back.
 */
import { readBodyText, readWithIdleTimeout, UpstreamError } from '@gatekeeper/providers';
import type { UpstreamResponse } from '@gatekeeper/providers';
import { SseEventTooLargeError, SseParser } from '@gatekeeper/sse-proxy';
import type { SseEvent } from '@gatekeeper/sse-proxy';
import type { ResolvedModel } from '../catalogue.ts';
import type { AttemptResult } from './upstream.ts';

export function hasContentDelta(json: Record<string, unknown>): boolean {
  const choices = json['choices'];
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const delta = isRecord(first) ? first['delta'] : undefined;
  if (!isRecord(delta)) return false;
  const toolCalls = delta['tool_calls'];
  // Reasoning models (gpt-oss on Groq, Ollama thinking models) stream `reasoning` /
  // `reasoning_content` before `content`; the client receives those tokens, so they count for TTFT.
  const textFields = ['content', 'reasoning', 'reasoning_content'] as const;
  return (
    textFields.some((field) => {
      const value = delta[field];
      return typeof value === 'string' && value.length > 0;
    }) ||
    (Array.isArray(toolCalls) && toolCalls.length > 0)
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface Tokens {
  input: number | null;
  output: number | null;
  cached: number | null;
}

export const NO_TOKENS: Tokens = { input: null, output: null, cached: null };

export function tokensFrom(usage: unknown): Tokens {
  if (!isRecord(usage)) return NO_TOKENS;
  const details = usage['prompt_tokens_details'];
  return {
    input: asNumber(usage['prompt_tokens']),
    output: asNumber(usage['completion_tokens']),
    cached: isRecord(details) ? asNumber(details['cached_tokens']) : null,
  };
}

export type Classified =
  | { type: 'error' }
  | { type: 'usage_only'; usage: unknown }
  | { type: 'content'; json: Record<string, unknown> };

/** Every non-[DONE] data event must be a JSON object; anything else is upstream garbage. */
export function classifyChunk(data: string): Classified {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new UpstreamError('network', 'Provider sent an event that is not JSON');
  }
  if (!isRecord(value)) {
    throw new UpstreamError('network', 'Provider sent an unexpected event');
  }
  if (value['error']) return { type: 'error' };
  const usage = value['usage'];
  const choices = value['choices'];
  if (usage !== null && usage !== undefined && Array.isArray(choices) && choices.length === 0) {
    return { type: 'usage_only', usage };
  }
  return { type: 'content', json: value };
}

/**
 * The body sent to one candidate: the client's body with `model` rewritten to the upstream id,
 * the plan's `max_tokens` applied, and, for streams, `include_usage` so token counts are always
 * available for accounting.
 */
export function buildUpstreamBody(
  base: Record<string, unknown>,
  model: ResolvedModel,
  stream: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...base, model: model.upstreamModel };
  if (stream && model.provider.supportsIncludeUsage) {
    const options = isRecord(base['stream_options']) ? base['stream_options'] : {};
    body['stream_options'] = { ...options, include_usage: true };
  }
  return body;
}

/** Reads a whole body and checks that it is a JSON object. Throws UpstreamError. */
export async function readJsonObject(
  upstream: UpstreamResponse,
): Promise<{ text: string; json: Record<string, unknown> }> {
  try {
    const text = await readBodyText(upstream);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError('network', 'Provider returned a body that is not JSON');
    }
    if (!isRecord(json)) {
      throw new UpstreamError('network', 'Provider returned an unexpected JSON body');
    }
    return { text, json };
  } finally {
    upstream.dispose();
  }
}

export interface OpenedStream {
  chunks: AsyncGenerator<Uint8Array, void, undefined>;
  parser: SseParser;
  /** Events read before the commit point, in order, including the committing one. */
  pending: SseEvent[];
  /** Cancels the upstream stream and frees its connection. Safe to call more than once. */
  release: () => void;
}

export type ChatPayload =
  | { kind: 'json'; text: string; json: Record<string, unknown> }
  | { kind: 'stream'; open: OpenedStream };

/** Would writing this event put bytes on the wire (and so commit the response)? */
function commits(classified: Classified, clientWantsUsage: boolean): boolean {
  if (classified.type === 'error') {
    throw new UpstreamError('network', 'Provider sent an error event before any output');
  }
  if (classified.type === 'usage_only') return clientWantsUsage;
  // A role-only chunk (`delta: {role}`) carries nothing a client could act on, so it stays
  // buffered; a chunk with a finish_reason is a complete (if empty) answer.
  return hasContentDelta(classified.json) || hasFinishReason(classified.json);
}

function hasFinishReason(json: Record<string, unknown>): boolean {
  const choices = json['choices'];
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  return isRecord(first) && typeof first['finish_reason'] === 'string';
}

/** Upper bound on bytes held back before the commit point (role chunks, hidden usage). */
export const MAX_PENDING_CHARS = 64 * 1024;

export interface ChatAttemptOptions {
  stream: boolean;
  clientWantsUsage: boolean;
  idleTimeoutMs: number;
  headers: Record<string, string> | undefined;
}

export async function attemptChat(
  model: ResolvedModel,
  upstreamBody: Record<string, unknown>,
  options: ChatAttemptOptions,
  signal: AbortSignal | undefined,
): Promise<AttemptResult<ChatPayload>> {
  const started = performance.now();
  const upstream = await model.client.chat(upstreamBody, {
    signal,
    stream: options.stream,
    headers: options.headers,
  });
  if (!upstream.ok) return upstream;
  const headersMs = performance.now() - started;

  if (!options.stream) {
    try {
      const { text, json } = await readJsonObject(upstream);
      return {
        ok: true,
        response: upstream,
        value: { kind: 'json', text, json },
        release: () => undefined,
        latencyMs: headersMs,
      };
    } catch (err) {
      if (err instanceof UpstreamError) return { ok: false, error: err };
      throw err;
    }
  }

  const chunks = readWithIdleTimeout(upstream, options.idleTimeoutMs);
  const parser = new SseParser();
  const pending: SseEvent[] = [];
  // Only the latest usage-only chunk is kept while it is hidden from the client.
  let hiddenUsage: SseEvent | undefined;
  let pendingChars = 0;
  const release = (): void => {
    void chunks.return(undefined).catch(() => undefined);
    upstream.dispose();
  };
  const ready = (rest: SseEvent[]): AttemptResult<ChatPayload> => {
    if (hiddenUsage) pending.unshift(hiddenUsage);
    pending.push(...rest);
    return {
      ok: true,
      response: upstream,
      value: { kind: 'stream', open: { chunks, parser, pending, release } },
      release,
      latencyMs: performance.now() - started,
    };
  };
  /** Buffers events in order until one commits; returns the events after the committing one. */
  const scan = (events: SseEvent[]): { committed: boolean; rest: SseEvent[] } => {
    for (const [i, event] of events.entries()) {
      // Comments and heartbeats are never forwarded before the response starts: drop them.
      if (event.kind === 'control') continue;
      if (event.data === '[DONE]') {
        pending.push(event);
        return { committed: true, rest: events.slice(i + 1) };
      }
      const classified = classifyChunk(event.data);
      if (commits(classified, options.clientWantsUsage)) {
        pending.push(event);
        return { committed: true, rest: events.slice(i + 1) };
      }
      if (classified.type === 'usage_only') {
        pendingChars += event.raw.length - (hiddenUsage?.raw.length ?? 0);
        hiddenUsage = event;
      } else {
        pendingChars += event.raw.length;
        pending.push(event);
      }
      if (pendingChars > MAX_PENDING_CHARS) {
        // 413 is neither retried nor failed over: the provider would only send the same thing.
        throw new UpstreamError('http', 'Provider sent too much data before any output', {
          status: 413,
        });
      }
    }
    return { committed: false, rest: [] };
  };
  try {
    for (;;) {
      const next = await chunks.next();
      if (next.done) break;
      const { committed, rest } = scan(parser.feed(next.value));
      if (committed) return ready(rest);
    }
    const { committed, rest } = scan(parser.flush());
    if (committed) return ready(rest);
    throw new UpstreamError('network', 'Provider stream ended without events');
  } catch (err) {
    release();
    if (err instanceof UpstreamError) return { ok: false, error: err };
    if (err instanceof SseEventTooLargeError) {
      return { ok: false, error: new UpstreamError('network', err.message) };
    }
    throw err;
  }
}
