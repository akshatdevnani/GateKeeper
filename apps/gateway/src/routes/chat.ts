/**
 * POST /v1/chat/completions: a thin pass-through to the resolved provider.
 *
 * The body is forwarded unchanged except for `model` (public id -> upstream id) and, for
 * streams, `stream_options.include_usage` so token counts are always available for logging.
 * Streams are forwarded event by event using each event's original text. The HTTP status and
 * headers are only written once the first upstream event has parsed, so any failure before
 * that point can still be a normal OpenAI-shaped JSON error (and, later, a fallback).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { readBodyText, readWithIdleTimeout, UpstreamError } from '@gatekeeper/providers';
import {
  SseClosedError,
  SseEventTooLargeError,
  SseParser,
  createSseWriter,
  formatData,
} from '@gatekeeper/sse-proxy';
import type { SseEvent, SseWriter } from '@gatekeeper/sse-proxy';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Catalogue, ResolvedModel } from '../catalogue.ts';
import type { Config } from '../config.ts';
import { ApiError, replyWithError, sentError } from '../errors.ts';
import { sanitizeUpstreamText } from '../sanitize.ts';
import { RequestTimer } from '../timing.ts';
import type { PriceBook } from '../pricing/prices.ts';
import { recordUsage } from '../usage.ts';
import type { ChatOutcome, UsageRecord } from '../usage.ts';
import { charsToTokens, deltaChars, estimateInputTokens } from '../usage/estimate.ts';
import type { InflightTracker } from '../usage/inflight.ts';
import type { UsageWriter } from '../usage/writer.ts';

const GENERIC_REJECTION = 'The upstream provider rejected the request.';

const STREAM_ERROR_EVENT = {
  error: {
    message: 'The upstream provider reported an error.',
    type: 'api_error',
    param: null,
    code: 'upstream_stream_error',
  },
};

export interface ChatRouteOptions {
  catalogue: Catalogue;
  config: Config;
  /** Where finished requests are recorded; omitted in tests that don't need usage rows. */
  usage?: Pick<UsageWriter, 'enqueue'> | undefined;
  prices?: Pick<PriceBook, 'lookup'> | undefined;
  /** Lets shutdown wait for requests that have not queued their usage row yet. */
  inflight?: InflightTracker | undefined;
  /** Test hook: extra headers for the upstream request. Never a client passthrough. */
  upstreamHeaders?: ((clientHeaders: IncomingHttpHeaders) => Record<string, string>) | undefined;
}

const chatSchema = z.looseObject({
  model: z.string(),
  messages: z.array(z.looseObject({ role: z.string() })).min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().nullish() }).nullish(),
  n: z
    .number()
    .refine((v) => v === 1, 'Only n=1 is supported.')
    .optional(),
});

type ChatBody = z.infer<typeof chatSchema>;

interface Mapped {
  apiError: ApiError;
  outcome: ChatOutcome;
}

function mapUpstreamError(err: UpstreamError, apiKey: string | undefined): Mapped {
  const upstream = (status: number, code: string, headers?: Record<string, number>): Mapped => ({
    apiError: new ApiError(status, 'Upstream request failed.', {
      code,
      ...(headers && { headers }),
    }),
    outcome: 'upstream_error',
  });
  switch (err.kind) {
    case 'aborted':
      return {
        apiError: new ApiError(499, 'Client closed request.', { code: 'client_closed_request' }),
        outcome: 'client_aborted',
      };
    case 'timeout':
      return { apiError: upstream(504, 'upstream_timeout').apiError, outcome: 'timeout' };
    case 'network':
      return upstream(502, 'upstream_error');
    case 'http':
      break;
  }
  switch (err.status) {
    case 400:
    case 422: {
      const message = err.upstreamMessage
        ? sanitizeUpstreamText(err.upstreamMessage, apiKey)
        : GENERIC_REJECTION;
      return {
        apiError: new ApiError(400, message || GENERIC_REJECTION, {
          code: 'upstream_invalid_request',
          expose: true,
        }),
        outcome: 'upstream_error',
      };
    }
    case 401:
    case 403:
      return upstream(502, 'upstream_auth_error');
    case 404:
      return upstream(502, 'upstream_model_not_found');
    case 429:
      return upstream(
        503,
        'upstream_rate_limited',
        err.retryAfter === undefined ? undefined : { 'retry-after': err.retryAfter },
      );
    default:
      return upstream(502, 'upstream_error');
  }
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Tokens {
  input: number | null;
  output: number | null;
  cached: number | null;
}

const NO_TOKENS: Tokens = { input: null, output: null, cached: null };

function tokensFrom(usage: unknown): Tokens {
  if (!isRecord(usage)) return NO_TOKENS;
  const details = usage['prompt_tokens_details'];
  return {
    input: asNumber(usage['prompt_tokens']),
    output: asNumber(usage['completion_tokens']),
    cached: isRecord(details) ? asNumber(details['cached_tokens']) : null,
  };
}

function hasContentDelta(json: Record<string, unknown>): boolean {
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

function firstIssue(error: z.ZodError): ApiError {
  const issue = error.issues[0];
  const param = issue && issue.path.length > 0 ? issue.path.join('.') : null;
  const message = issue ? `${param ? `${param}: ` : ''}${issue.message}` : 'Invalid request.';
  return new ApiError(400, message, { code: 'invalid_request_body', param });
}

function logUpstreamFailure(log: FastifyBaseLogger, provider: string, err: UpstreamError): void {
  // Metadata only: upstream text (even sanitized) never goes to the logs.
  const meta = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : sanitizeUpstreamText(value, undefined, 100);
  log.warn(
    {
      provider,
      upstream_kind: err.kind,
      upstream_status: err.status,
      upstream_type: meta(err.upstreamType),
      upstream_code: meta(err.upstreamCode),
      upstream_message_length: err.upstreamMessage?.length,
    },
    'upstream request failed',
  );
}

type Classified =
  | { type: 'error' }
  | { type: 'usage_only'; usage: unknown }
  | { type: 'content'; json: Record<string, unknown> };

/** Every non-[DONE] data event must be a JSON object; anything else is upstream garbage. */
function classifyChunk(data: string): Classified {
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

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Per-request accounting state, created once auth has passed and before the body is parsed. */
interface UsageScope {
  ts: Date;
  rowUid: string;
  timer: RequestTimer;
  /** Once-only guard: the handler, the error handler and the abandon timer all race to record. */
  recorded: boolean;
  release: () => void;
}

const scopes = new WeakMap<FastifyRequest, UsageScope>();

// If the client vanishes before the handler runs (mid-upload) nothing else records the request.
const ABANDON_GRACE_MS = 5000;

type FinalRecord = Omit<UsageRecord, 'ts' | 'row_uid' | 'request_id' | 'tenant_id' | 'key_id'>;

export function chatRoutes(app: FastifyInstance, opts: ChatRouteOptions): void {
  const { catalogue, config } = opts;

  /** Records the request exactly once, whichever path gets here first. Never throws. */
  const emit = (request: FastifyRequest, scope: UsageScope, record: FinalRecord): void => {
    if (scope.recorded) return;
    scope.recorded = true;
    try {
      const auth = request.auth;
      if (!auth) return;
      recordUsage(
        { log: request.log, writer: opts.usage, prices: opts.prices },
        {
          ...record,
          ts: scope.ts,
          row_uid: scope.rowUid,
          request_id: request.id,
          tenant_id: auth.tenantId,
          key_id: auth.keyId,
        },
      );
    } catch (err) {
      request.log.error({ err }, 'failed to record usage');
    } finally {
      scope.release();
    }
  };

  /** A request that never reached the handler body: parser errors, or a client that left. */
  const emitEarly = (
    request: FastifyRequest,
    scope: UsageScope,
    httpStatus: number,
    errorCode: string | null,
    outcome: ChatOutcome,
  ): void => {
    const t = scope.timer.snapshot();
    emit(request, scope, {
      provider: null,
      model: null,
      upstream_model: null,
      route: null,
      stream: null,
      status: outcome,
      http_status: httpStatus,
      input_tokens: null,
      output_tokens: null,
      cached_input_tokens: null,
      usage_estimated: false,
      ttft_ms: null,
      latency_ms: round2(t.latencyMs),
      upstream_ms: null,
      downstream_wait_ms: null,
      overhead_ms: round2(t.overheadMs),
      client_aborted: outcome === 'client_aborted',
      error_code: errorCode,
    });
  };

  // Route-level hook: runs after the scope's auth hook and before the body is read, so the start
  // time covers body upload and an authenticated request is always accounted for.
  const startUsage = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!request.auth) return;
    const scope: UsageScope = {
      ts: new Date(),
      rowUid: randomUUID(),
      timer: new RequestTimer(),
      recorded: false,
      release: opts.inflight?.begin() ?? (() => undefined),
    };
    scopes.set(request, scope);
    reply.raw.once('close', () => {
      if (scope.recorded) return;
      setTimeout(
        () => emitEarly(request, scope, 499, 'client_closed_request', 'client_aborted'),
        ABANDON_GRACE_MS,
      ).unref();
    });
  };

  // Body-parser failures (invalid JSON, 413, 415) never reach the handler; record them here.
  const errorHandler = (
    error: Parameters<typeof replyWithError>[0],
    request: FastifyRequest,
    reply: FastifyReply,
  ): void => {
    replyWithError(error, request, reply);
    const scope = scopes.get(request);
    const sent = sentError(reply);
    if (scope && sent) emitEarly(request, scope, sent.status, sent.code, 'rejected');
  };

  app.post(
    '/v1/chat/completions',
    { onRequest: startUsage, errorHandler },
    async (request, reply) => {
      const scope: UsageScope = scopes.get(request) ?? {
        ts: new Date(),
        rowUid: randomUUID(),
        timer: new RequestTimer(),
        recorded: false,
        release: () => undefined,
      };
      const { timer } = scope;
      const log = request.log;
      let resolved: ResolvedModel | undefined;
      let route: string | null = null;
      let messages: unknown;
      let stream: boolean | null = null;
      let upstreamCalled = false;
      let outcome: ChatOutcome = 'ok';
      let httpStatus = 200;
      let errorCode: string | null = null;
      let tokens: Tokens = NO_TOKENS;
      // Set once the 200 and headers are out (decides the HTTP status).
      let streamCommitted = false;
      // Set when a content/reasoning/tool-call delta was seen; only then may tokens have been
      // generated, so only then is an estimate honest (a role-only chunk is not output).
      let outputObserved = false;
      let outputChars = 0;

      const finish = (): void => {
        if (scope.recorded) return;
        // Requests rejected before auth never reach this handler; the usage table needs a tenant.
        if (!request.auth) return;
        try {
          const t = timer.snapshot();
          let { input, output } = tokens;
          let estimated = false;
          if (input === null && output === null && streamCommitted && outputObserved) {
            input = estimateInputTokens(messages);
            output = charsToTokens(outputChars);
            estimated = true;
          }
          emit(request, scope, {
            provider: resolved?.provider.id ?? null,
            model: resolved?.publicId ?? null,
            upstream_model: resolved?.upstreamModel ?? null,
            route,
            stream,
            status: outcome,
            http_status: httpStatus,
            input_tokens: input,
            output_tokens: output,
            cached_input_tokens: estimated ? null : tokens.cached,
            usage_estimated: estimated,
            ttft_ms: t.ttftMs === null ? null : round2(t.ttftMs),
            latency_ms: round2(t.latencyMs),
            upstream_ms: upstreamCalled ? round2(t.upstreamMs) : null,
            downstream_wait_ms: upstreamCalled ? round2(t.downstreamWaitMs) : null,
            overhead_ms: round2(t.overheadMs),
            client_aborted: outcome === 'client_aborted',
            error_code: errorCode,
          });
        } catch (err) {
          log.error({ err }, 'failed to record usage');
          scope.release();
        }
      };

      const reject = (err: ApiError): ApiError => {
        outcome = 'rejected';
        return err;
      };

      /** Converts an upstream failure into the client-facing ApiError and records the outcome. */
      const failWith = (err: UpstreamError): ApiError => {
        const mapped = mapUpstreamError(err, resolved?.provider.apiKey);
        if (mapped.outcome !== 'client_aborted') {
          logUpstreamFailure(log, resolved?.provider.id ?? 'unknown', err);
        }
        outcome = mapped.outcome;
        httpStatus = mapped.apiError.status;
        errorCode = mapped.apiError.code;
        return mapped.apiError;
      };

      try {
        const requested: unknown = isRecord(request.body) ? request.body['model'] : undefined;
        if (typeof requested === 'string') route = requested;
        const parsed = chatSchema.safeParse(request.body);
        if (!parsed.success) throw reject(firstIssue(parsed.error));
        const body: ChatBody = parsed.data;
        stream = body.stream === true;
        messages = body.messages;

        const model = catalogue.resolve(body.model);
        if (!model) {
          throw reject(
            new ApiError(404, `The model \`${body.model}\` does not exist.`, {
              code: 'model_not_found',
              param: 'model',
            }),
          );
        }
        resolved = model;

        const clientWantsUsage = body.stream_options?.include_usage === true;
        const upstreamBody: Record<string, unknown> = { ...body, model: model.upstreamModel };
        if (stream && model.provider.supportsIncludeUsage) {
          upstreamBody['stream_options'] = { ...body.stream_options, include_usage: true };
        }

        const abort = new AbortController();
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) abort.abort();
        });

        const provider = model.provider.id;
        const upstreamHeaders = opts.upstreamHeaders?.(request.headers);

        upstreamCalled = true;
        const upstream = await timer.upstream(() =>
          model.client.chat(upstreamBody, {
            signal: abort.signal,
            stream: stream === true,
            headers: upstreamHeaders,
          }),
        );
        if (!upstream.ok) throw failWith(upstream.error);

        if (!stream) {
          try {
            const text = await timer.upstream(() => readBodyText(upstream));
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              throw new UpstreamError('network', 'Provider returned a body that is not JSON');
            }
            if (!isRecord(json)) {
              throw new UpstreamError('network', 'Provider returned an unexpected JSON body');
            }
            tokens = tokensFrom(json['usage']);
            return reply
              .header('x-gatekeeper-provider', provider)
              .type('application/json; charset=utf-8')
              .send(text);
          } catch (err) {
            throw err instanceof UpstreamError ? failWith(err) : err;
          } finally {
            upstream.dispose();
          }
        }

        // Streaming from here on.
        const parser = new SseParser();
        let writer = undefined as SseWriter | undefined;
        let finished = false;
        const out = reply.raw;
        let lastUsage: unknown;

        const ensureWriter = (): SseWriter => {
          if (!writer) {
            reply.hijack();
            out.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
              'x-request-id': request.id,
              'x-gatekeeper-provider': provider,
            });
            writer = createSseWriter(out);
            streamCommitted = true;
          }
          return writer;
        };
        // The response is committed only when something client-visible is actually written.
        const send = (text: string): Promise<void> =>
          timer.downstream(() => ensureWriter().write(text));

        const processEvent = async (event: SseEvent): Promise<void> => {
          if (event.kind === 'control') {
            // Heartbeats and comments never commit the response; before it starts they are dropped.
            if (writer) await send(event.raw);
            return;
          }
          if (event.data === '[DONE]') {
            await send(event.raw);
            finished = true;
            return;
          }
          const classified = classifyChunk(event.data);
          if (classified.type === 'error') {
            if (!writer) {
              throw new UpstreamError('network', 'Provider sent an error event before any output');
            }
            // Never forward upstream error text; the gateway speaks for itself.
            log.warn({ provider, upstream_kind: 'stream_event' }, 'upstream request failed');
            outcome = 'upstream_error';
            errorCode = 'upstream_stream_error';
            finished = true;
            await send(formatData(STREAM_ERROR_EVENT));
            return;
          }
          if (classified.type === 'usage_only') {
            lastUsage = classified.usage;
            if (!clientWantsUsage) return;
            await send(event.raw);
            return;
          }
          const usage = classified.json['usage'];
          if (usage !== null && usage !== undefined) lastUsage = usage;
          if (hasContentDelta(classified.json)) {
            timer.markFirstContent();
            outputObserved = true;
          }
          outputChars += deltaChars(classified.json);
          await send(event.raw);
        };

        const chunks = readWithIdleTimeout(upstream, config.upstreamIdleTimeoutMs);
        try {
          consume: {
            for (;;) {
              const next = await timer.upstream(() => chunks.next());
              if (next.done) break;
              for (const event of parser.feed(next.value)) {
                await processEvent(event);
                if (finished) break consume;
              }
            }
            for (const event of parser.flush()) {
              await processEvent(event);
              if (finished) break consume;
            }
          }
          if (!finished) {
            throw new UpstreamError(
              'network',
              writer
                ? 'Provider stream ended before [DONE]'
                : 'Provider stream ended without events',
            );
          }
          if (tokens.input === null && tokens.output === null) tokens = tokensFrom(lastUsage);
          writer?.end();
          return reply;
        } catch (err) {
          tokens = tokensFrom(lastUsage);
          if (err instanceof SseClosedError) {
            abort.abort();
            outcome = 'client_aborted';
            errorCode = 'client_closed_request';
            return reply;
          }
          const failure =
            err instanceof UpstreamError
              ? err
              : err instanceof SseEventTooLargeError
                ? new UpstreamError('network', err.message)
                : undefined;
          if (!writer) {
            if (failure) throw failWith(failure);
            httpStatus = 500;
            errorCode = 'internal_error';
            throw err;
          }
          // Headers are out: the only honest signal left is an error event, then close without [DONE].
          if (failure?.kind === 'aborted') {
            outcome = 'client_aborted';
            errorCode = 'client_closed_request';
            return reply;
          }
          if (failure) logUpstreamFailure(log, provider, failure);
          else log.error({ err }, 'unexpected error while streaming');
          outcome = failure?.kind === 'timeout' ? 'timeout' : 'upstream_error';
          errorCode = 'upstream_stream_error';
          try {
            await timer.downstream(() =>
              (writer as SseWriter).write(
                formatData({
                  error: {
                    message:
                      failure?.kind === 'timeout'
                        ? 'The upstream provider stopped responding.'
                        : 'The upstream provider stream failed.',
                    type: 'api_error',
                    param: null,
                    code: 'upstream_stream_error',
                  },
                }),
              ),
            );
          } catch {
            // Client already gone; nothing left to tell it.
          }
          writer.end();
          return reply;
        } finally {
          // Record before the awaited cleanup: the response may already be complete, and shutdown
          // must not find the row missing while the upstream body is still being cancelled.
          finish();
          await chunks.return(undefined).catch(() => undefined);
          upstream.dispose();
        }
      } catch (err) {
        if (err instanceof ApiError) {
          httpStatus = err.status;
          errorCode = err.code;
        } else if (!reply.sent && !reply.raw.headersSent) {
          httpStatus = 500;
          errorCode = 'internal_error';
        }
        throw err;
      } finally {
        finish();
      }
    },
  );
}
