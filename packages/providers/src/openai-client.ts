/**
 * OpenAI-compatible client (OpenAI, Groq, Gemini, Ollama, mock-provider): chat completions and
 * embeddings over the shared `postJson` plumbing. The body is passed through as raw bytes; the
 * gateway never re-serialises responses from these providers. Retries and circuit breaking live
 * in `retry.ts` / `breaker.ts`, layered on top by the caller.
 */
import { DEFAULT_TIMEOUTS, postJson } from './http.ts';
import type {
  ChatOptions,
  ChatResult,
  ChatTimeouts,
  ProviderAdapter,
  ProviderConfig,
} from './types.ts';

export {
  DEFAULT_TIMEOUTS,
  ERROR_BODY_TIMEOUT_MS,
  MAX_ERROR_BODY_BYTES,
  readBodyText,
  readWithIdleTimeout,
} from './http.ts';

export class OpenAICompatibleClient implements ProviderAdapter {
  readonly config: ProviderConfig;
  readonly #timeouts: ChatTimeouts;

  constructor(config: ProviderConfig, timeouts: Partial<ChatTimeouts> = {}) {
    this.config = config;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  }

  chat(body: unknown, options: ChatOptions): Promise<ChatResult> {
    return this.#post('chat/completions', body, options);
  }

  /** Always non-stream; `options.stream` is ignored. The raw JSON body is passed through. */
  embeddings(body: unknown, options: ChatOptions): Promise<ChatResult> {
    return this.#post('embeddings', body, { ...options, stream: false });
  }

  #post(path: string, body: unknown, options: ChatOptions): Promise<ChatResult> {
    return postJson({
      providerId: this.config.id,
      url: `${this.config.baseUrl.replace(/\/+$/, '')}/${path}`,
      authHeaders: this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {},
      body,
      options,
      timeouts: this.#timeouts,
    });
  }
}
