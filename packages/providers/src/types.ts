export interface ProviderConfig {
  id: string;
  baseUrl: string;
  apiKey?: string | undefined;
  /** Upstream model ids this provider is allowed to serve. */
  models: string[];
  /** Whether `stream_options.include_usage` is understood upstream. */
  supportsIncludeUsage: boolean;
}

export type UpstreamErrorKind = 'http' | 'timeout' | 'network' | 'aborted';

/** A failed upstream call. Never carries credentials. */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly status: number | undefined;
  /** Seconds, from the upstream `Retry-After` header. */
  readonly retryAfter: number | undefined;
  /** Structured `error.message` from the upstream JSON body. Never raw body text. Untrusted. */
  readonly upstreamMessage: string | undefined;
  /** Structured `error.type` from the upstream JSON body. Untrusted. */
  readonly upstreamType: string | undefined;
  /** Structured `error.code` from the upstream JSON body. Untrusted. */
  readonly upstreamCode: string | undefined;

  constructor(
    kind: UpstreamErrorKind,
    message: string,
    details: {
      status?: number;
      retryAfter?: number;
      upstreamMessage?: string;
      upstreamType?: string;
      upstreamCode?: string;
    } = {},
  ) {
    super(message);
    this.name = 'UpstreamError';
    this.kind = kind;
    this.status = details.status;
    this.retryAfter = details.retryAfter;
    this.upstreamMessage = details.upstreamMessage;
    this.upstreamType = details.upstreamType;
    this.upstreamCode = details.upstreamCode;
  }
}

export interface ChatTimeouts {
  /** Time until upstream response headers arrive. Default 30 s. */
  headersTimeoutMs: number;
  /** Non-stream only: the whole call including reading the body. Default 120 s. */
  totalTimeoutMs: number;
}

export interface ChatOptions {
  /** The caller's cancellation (e.g. client disconnect). */
  signal?: AbortSignal | undefined;
  stream: boolean;
  /** Extra request headers. Reserved for the gateway's own use, never client passthrough. */
  headers?: Record<string, string> | undefined;
}

export interface UpstreamResponse {
  ok: true;
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
  /** Combined caller + timeout signal; aborts the body read on timeout or cancellation. */
  signal: AbortSignal;
  /** Clears timers. Call when finished with the body (idempotent). */
  dispose(): void;
  /** Classifies a failure while reading the body: aborted, timeout or network. */
  toError(err: unknown): UpstreamError;
  /**
   * Set by adapters that apply the stream idle timeout themselves to the raw upstream reads
   * (Anthropic), so `readWithIdleTimeout` must not time the translated output again.
   */
  idleTimeoutManaged?: boolean;
}

export type ChatResult = UpstreamResponse | { ok: false; error: UpstreamError };

/**
 * What the gateway calls. Every adapter accepts an OpenAI-format body and yields an
 * OpenAI-format response body (raw passthrough for OpenAI-compatible providers, translated for
 * Anthropic), so the request pipeline never knows which wire protocol is behind a provider.
 */
export interface ProviderAdapter {
  readonly config: ProviderConfig;
  chat(body: unknown, options: ChatOptions): Promise<ChatResult>;
  /** Absent when the provider has no embeddings API (Anthropic). Never streams. */
  embeddings?(body: unknown, options: ChatOptions): Promise<ChatResult>;
}
