/**
 * Anthropic Messages API adapter. Accepts an OpenAI chat-completions body and returns an
 * OpenAI-format response (JSON, or an SSE byte stream ending `data: [DONE]`), so the gateway
 * pipeline never sees the Anthropic wire format (ADR-029). The mapping itself lives in
 * `anthropic-translate.ts`; this module does the I/O: POST `/v1/messages`, error mapping, and
 * re-serialising the typed Anthropic event stream chunk by chunk (TTFT is preserved, bytes are
 * not passed through).
 *
 * Built and tested against fixtures only (ADR-018: no Anthropic key).
 */
import { SseParser } from '@gatekeeper/sse-proxy';
import { DEFAULT_TIMEOUTS, postJson, readBodyText } from './http.ts';
import {
  StreamTranslator,
  RequestTranslationError,
  toAnthropicRequest,
  toOpenAIResponse,
} from './anthropic-translate.ts';
import { UpstreamError } from './types.ts';
import type {
  ChatOptions,
  ChatResult,
  ChatTimeouts,
  ProviderAdapter,
  ProviderConfig,
  UpstreamResponse,
} from './types.ts';

export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30_000;

export interface AnthropicClientOptions {
  timeouts?: Partial<ChatTimeouts>;
  anthropicVersion?: string;
  /**
   * Max silence on the raw upstream stream (pings count as activity). The returned response is
   * flagged `idleTimeoutManaged`, so `readWithIdleTimeout` does not time it a second time.
   */
  streamIdleTimeoutMs?: number;
  /** Unix-seconds clock for the `created` field; injectable for tests. */
  nowSeconds?: () => number;
}

function localBadRequest(message: string): ChatResult {
  return {
    ok: false,
    error: new UpstreamError('http', 'Request cannot be translated for Anthropic', {
      status: 400,
      upstreamType: 'invalid_request_error',
      upstreamMessage: message,
    }),
  };
}

function wantsUsage(body: unknown): boolean {
  const opts = (body as { stream_options?: { include_usage?: unknown } } | null)?.stream_options;
  return opts?.include_usage === true;
}

export class AnthropicClient implements ProviderAdapter {
  readonly config: ProviderConfig;
  readonly #timeouts: ChatTimeouts;
  readonly #version: string;
  readonly #now: () => number;
  readonly #idleMs: number;

  constructor(config: ProviderConfig, options: AnthropicClientOptions = {}) {
    this.config = config;
    this.#idleMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
    this.#version = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.#now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  async chat(body: unknown, options: ChatOptions): Promise<ChatResult> {
    let request;
    try {
      request = toAnthropicRequest(body, options.stream);
    } catch (err) {
      if (err instanceof RequestTranslationError) return localBadRequest(err.message);
      throw err;
    }

    const upstream = await postJson({
      providerId: this.config.id,
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/v1/messages`,
      authHeaders: {
        ...(this.config.apiKey && { 'x-api-key': this.config.apiKey }),
        'anthropic-version': this.#version,
      },
      body: request,
      options,
      timeouts: this.#timeouts,
    });
    if (!upstream.ok) return upstream;

    return options.stream
      ? this.#translateStream(upstream, wantsUsage(body))
      : this.#translateJson(upstream);
  }

  async #translateJson(upstream: UpstreamResponse): Promise<ChatResult> {
    let text: string;
    try {
      text = await readBodyText(upstream);
    } catch (err) {
      return { ok: false, error: upstream.toError(err) };
    } finally {
      upstream.dispose();
    }
    let translated: unknown;
    try {
      translated = toOpenAIResponse(JSON.parse(text), this.#now());
    } catch {
      translated = undefined;
    }
    if (!translated) {
      return {
        ok: false,
        error: new UpstreamError('network', `Provider ${this.config.id} sent an invalid response`, {
          status: upstream.status,
        }),
      };
    }
    const response = new Response(JSON.stringify(translated), {
      headers: { 'content-type': 'application/json' },
    });
    return {
      ...upstream,
      headers: response.headers,
      body: response.body as ReadableStream<Uint8Array>,
      dispose: () => undefined,
    };
  }

  #translateStream(upstream: UpstreamResponse, includeUsage: boolean): ChatResult {
    const reader = upstream.body.getReader();
    const parser = new SseParser();
    const translator = new StreamTranslator({ includeUsage, nowSeconds: this.#now() });
    const encoder = new TextEncoder();
    const idleMs = this.#idleMs;
    const providerId = this.config.id;

    // The idle timeout applies to raw upstream reads only: pings and thinking deltas keep the
    // stream alive even though they produce no translated output.
    const readRaw = async (): ReturnType<typeof reader.read> => {
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new UpstreamError('timeout', `No data from provider ${providerId} for ${idleMs} ms`),
            ),
          idleMs,
        );
      });
      try {
        return await Promise.race([reader.read(), idle]);
      } finally {
        clearTimeout(timer);
      }
    };

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await readRaw();
            const events = done ? parser.flush() : parser.feed(value);
            const frames = events
              .filter((e) => e.kind === 'data')
              .flatMap((e) => translator.push(e.data));
            if (done) frames.push(...translator.truncated());
            if (frames.length > 0) controller.enqueue(encoder.encode(frames.join('')));
            if (done || translator.ended) {
              controller.close();
              void reader.cancel().catch(() => undefined);
              return;
            }
            if (frames.length > 0) return;
          }
        } catch (err) {
          void reader.cancel().catch(() => undefined);
          controller.error(err);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    return {
      ...upstream,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body,
      idleTimeoutManaged: true,
    };
  }
}
