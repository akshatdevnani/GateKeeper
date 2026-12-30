import { api, parseErrorBody, readJson } from './http.ts';
import type { ErrorBody } from './http.ts';
import { parseServerTiming } from '../lib/format.ts';
import { parseTrace } from './trace.ts';
import type { Trace } from './trace.ts';

export interface ChatRequest {
  model: string;
  prompt: string;
  temperature?: number;
  stream?: boolean;
  maxTokens?: number;
  /** Fault injection, honoured by the gateway only for debug_trace (demo) keys. */
  fault?: 'provider_down';
  /** Sent as `x-gatekeeper-cache: no-store`. */
  noCache?: boolean;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}

export interface ChatResult {
  status: number;
  ok: boolean;
  content: string;
  error: ErrorBody | null;
  model: string | null;
  usage: { prompt_tokens: number; completion_tokens: number } | null;
  requestId: string | null;
  cache: string | null;
  provider: string | null;
  rateLimit: { limit: string | null; remaining: string | null; reset: string | null };
  retryAfter: string | null;
  timing: Record<string, number>;
  trace: Trace | null;
  clientMs: number;
}

export async function startPlaygroundSession(turnstileToken: string): Promise<void> {
  await api('/api/playground/session', { method: 'POST', json: { turnstileToken } });
}

export async function listPlaygroundModels(): Promise<string[]> {
  const data = await api<{ data?: { id: string }[] }>('/api/playground/v1/models');
  return (data.data ?? []).map((m) => m.id);
}

interface StreamChunk {
  model?: string;
  choices?: { delta?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: ErrorBody;
}

async function readSse(
  res: Response,
  onDelta: ((t: string) => void) | undefined,
  acc: Pick<ChatResult, 'content' | 'model' | 'usage' | 'error'>,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (block: string): void => {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '' || payload === '[DONE]') continue;
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(payload) as StreamChunk;
      } catch {
        continue;
      }
      if (chunk.error) acc.error = chunk.error;
      if (chunk.model) acc.model = chunk.model;
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) {
        acc.content += delta;
        onDelta?.(delta);
      }
      if (chunk.usage) {
        acc.usage = {
          prompt_tokens: chunk.usage.prompt_tokens ?? 0,
          completion_tokens: chunk.usage.completion_tokens ?? 0,
        };
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n');
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      handle(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
  }
  if (buffer.trim()) handle(buffer);
}

/** One chat call through the cookie-protected playground route. Never throws on HTTP errors. */
export async function playgroundChat(req: ChatRequest): Promise<ChatResult> {
  const started = performance.now();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (req.fault) headers['x-gatekeeper-fault'] = req.fault;
  if (req.noCache) headers['x-gatekeeper-cache'] = 'no-store';
  const body: Record<string, unknown> = {
    model: req.model,
    messages: [{ role: 'user', content: req.prompt }],
    stream: req.stream === true,
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.stream) body.stream_options = { include_usage: true };

  const res = await fetch('/api/playground/v1/chat/completions', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(body),
    ...(req.signal ? { signal: req.signal } : {}),
  });

  const result: ChatResult = {
    status: res.status,
    ok: res.ok,
    content: '',
    error: null,
    model: null,
    usage: null,
    requestId: res.headers.get('x-request-id'),
    cache: res.headers.get('x-gatekeeper-cache'),
    provider: res.headers.get('x-gatekeeper-provider'),
    rateLimit: {
      limit: res.headers.get('x-ratelimit-limit-requests') ?? res.headers.get('x-ratelimit-limit'),
      remaining:
        res.headers.get('x-ratelimit-remaining-requests') ??
        res.headers.get('x-ratelimit-remaining'),
      reset: res.headers.get('x-ratelimit-reset-requests') ?? res.headers.get('x-ratelimit-reset'),
    },
    retryAfter: res.headers.get('retry-after'),
    timing: parseServerTiming(res.headers.get('server-timing')),
    trace: parseTrace(res.headers.get('x-gatekeeper-trace')),
    clientMs: 0,
  };

  const isSse = (res.headers.get('content-type') ?? '').includes('text/event-stream');
  if (res.ok && isSse) {
    await readSse(res, req.onDelta, result);
  } else {
    const data = await readJson(res);
    if (!res.ok) {
      result.error = parseErrorBody(data, res.status);
    } else if (typeof data === 'object' && data !== null) {
      const d = data as {
        model?: string;
        choices?: { message?: { content?: string | null } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      result.content = d.choices?.[0]?.message?.content ?? '';
      result.model = d.model ?? null;
      if (d.usage) {
        result.usage = {
          prompt_tokens: d.usage.prompt_tokens ?? 0,
          completion_tokens: d.usage.completion_tokens ?? 0,
        };
      }
    }
  }
  result.clientMs = performance.now() - started;
  return result;
}
