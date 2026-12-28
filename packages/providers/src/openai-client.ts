/**
 * Minimal OpenAI-compatible chat client over global `fetch` (undici keeps connections alive).
 * It owns the timeout policy so every caller distinguishes a provider timeout from a client
 * abort the same way. Retries and circuit breaking are layered on top in a later step.
 */
import { UpstreamError } from './types.ts';
import type {
  ChatOptions,
  ChatResult,
  ChatTimeouts,
  ProviderConfig,
  UpstreamResponse,
} from './types.ts';

export const DEFAULT_TIMEOUTS: ChatTimeouts = {
  headersTimeoutMs: 30_000,
  totalTimeoutMs: 120_000,
};

/** Upstream error bodies are read only up to this size. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Reading an error body is best-effort: a stalled body must not hide a known status. */
export const ERROR_BODY_TIMEOUT_MS = 2000;

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function errorCode(err: unknown): string | undefined {
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  const code = (cause ?? err) as { code?: unknown } | null;
  return typeof code?.code === 'string' ? code.code : undefined;
}

/**
 * Reads at most `maxBytes` of a body within `timeoutMs`. Returns undefined (and abandons the
 * body) if the read fails or stalls.
 */
async function readBoundedBestEffort(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  timeoutMs: number,
): Promise<string | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    for (;;) {
      const result = await Promise.race([reader.read(), deadline]);
      if (result === 'timeout') return undefined;
      if (result.done) break;
      chunks.push(result.value);
      size += result.value.length;
      if (size >= maxBytes) break;
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    // Not awaited: cancelling a stalled body must not stall us.
    void reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, maxBytes));
}

interface StructuredError {
  message?: string;
  type?: string;
  code?: string;
}

/** Only the structured fields; raw body text is never used as a message. */
function extractError(text: string | undefined): StructuredError {
  if (text === undefined) return {};
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null;
    const err = parsed?.error;
    if (typeof err !== 'object' || err === null || Array.isArray(err)) return {};
    const { message, type, code } = err as Record<string, unknown>;
    return {
      ...(typeof message === 'string' && { message }),
      ...(typeof type === 'string' && { type }),
      ...((typeof code === 'string' || typeof code === 'number') && { code: String(code) }),
    };
  } catch {
    return {};
  }
}

export class OpenAICompatibleClient {
  readonly config: ProviderConfig;
  readonly #timeouts: ChatTimeouts;

  constructor(config: ProviderConfig, timeouts: Partial<ChatTimeouts> = {}) {
    this.config = config;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  }

  async chat(body: unknown, options: ChatOptions): Promise<ChatResult> {
    const control = new AbortController();
    let timedOut = false;
    const headersTimer = setTimeout(() => {
      timedOut = true;
      control.abort();
    }, this.#timeouts.headersTimeoutMs);
    const totalTimer = options.stream
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          control.abort();
        }, this.#timeouts.totalTimeoutMs);

    const dispose = (): void => {
      clearTimeout(headersTimer);
      if (totalTimer) clearTimeout(totalTimer);
    };
    const signal = options.signal
      ? AbortSignal.any([options.signal, control.signal])
      : control.signal;

    // Caller abort wins over our own timers; otherwise a fired timer means timeout.
    const toError = (err: unknown): UpstreamError => {
      if (err instanceof UpstreamError) return err;
      if (options.signal?.aborted) {
        return new UpstreamError('aborted', 'Request aborted by the caller');
      }
      if (timedOut) {
        return new UpstreamError('timeout', `Provider ${this.config.id} timed out`);
      }
      const code = errorCode(err);
      return new UpstreamError(
        'network',
        `Could not reach provider ${this.config.id}${code ? ` (${code})` : ''}`,
      );
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: options.stream ? 'text/event-stream' : 'application/json',
      ...options.headers,
    };
    if (this.config.apiKey) headers['authorization'] = `Bearer ${this.config.apiKey}`;

    let response: Response;
    try {
      response = await fetch(`${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      dispose();
      return { ok: false, error: toError(err) };
    }

    if (!response.ok) {
      clearTimeout(headersTimer);
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      const text = response.body
        ? await readBoundedBestEffort(response.body, MAX_ERROR_BODY_BYTES, ERROR_BODY_TIMEOUT_MS)
        : undefined;
      dispose();
      if (options.signal?.aborted) return { ok: false, error: toError(undefined) };
      // A stalled body may still hold the connection; make sure it is released.
      if (text === undefined) control.abort();
      const structured = extractError(text);
      return {
        ok: false,
        error: new UpstreamError(
          'http',
          `Provider ${this.config.id} returned HTTP ${response.status}`,
          {
            status: response.status,
            ...(retryAfter !== undefined && { retryAfter }),
            ...(structured.message !== undefined && { upstreamMessage: structured.message }),
            ...(structured.type !== undefined && { upstreamType: structured.type }),
            ...(structured.code !== undefined && { upstreamCode: structured.code }),
          },
        ),
      };
    }

    clearTimeout(headersTimer);
    if (!response.body) {
      dispose();
      return {
        ok: false,
        error: new UpstreamError('network', `Provider ${this.config.id} sent an empty body`, {
          status: response.status,
        }),
      };
    }

    const result: UpstreamResponse = {
      ok: true,
      status: response.status,
      headers: response.headers,
      body: response.body,
      signal,
      dispose,
      toError,
    };
    return result;
  }
}

/** Reads a whole (bounded) response body as text; failures become UpstreamError. */
export async function readBodyText(
  response: UpstreamResponse,
  maxBytes = 16 * 1024 * 1024,
): Promise<string> {
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        throw new UpstreamError('network', 'Provider response body is too large');
      }
      chunks.push(value);
    }
  } catch (err) {
    throw response.toError(err);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Yields upstream chunks, failing with a `timeout` UpstreamError if no chunk arrives within
 * `idleTimeoutMs`. Stops (and cancels the body) when the consumer stops iterating.
 */
export async function* readWithIdleTimeout(
  response: UpstreamResponse,
  idleTimeoutMs: number,
): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = response.body.getReader();
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new UpstreamError('timeout', `No data from provider for ${idleTimeoutMs} ms`)),
          idleTimeoutMs,
        );
      });
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await Promise.race([reader.read(), idle]);
      } catch (err) {
        throw response.toError(err);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) return;
      yield result.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
