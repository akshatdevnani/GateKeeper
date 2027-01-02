/**
 * POST /v1/chat/completions: routing, fallback and a pass-through to the chosen provider.
 *
 * Flow: validate -> apply the plan's `max_tokens` rules -> route (an ordered candidate list) ->
 * admission hook -> candidate loop (breaker permit, retries with backoff, fallback; see
 * `upstream.ts` and `chat-attempt.ts`) -> forward the response.
 *
 * The body is forwarded unchanged except for `model` (public id -> upstream id), the plan's
 * `max_tokens` default/cap and, for streams, `stream_options.include_usage` so token counts are
 * always available for logging. Streams are forwarded event by event using each event's original
 * text. The HTTP status and headers are only written once the first client-visible upstream event
 * has arrived, so any failure before that point is a normal OpenAI-shaped JSON error or a
 * fallback to the next candidate; after it, fallback is impossible (ADR-030).
 */
import type { IncomingHttpHeaders } from 'node:http';
import { UpstreamError } from '@gatekeeper/providers';
import {
  SseClosedError,
  SseEventTooLargeError,
  createSseWriter,
  formatData,
} from '@gatekeeper/sse-proxy';
import type { SseEvent, SseWriter } from '@gatekeeper/sse-proxy';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Catalogue, ResolvedModel } from '../catalogue.ts';
import type { Config } from '../config.ts';
import { ApiError } from '../errors.ts';
import type { LatencyTracker } from '../latency.ts';
import { resolveMaxTokens } from '../plans.ts';
import type { PriceBook } from '../pricing/prices.ts';
import { needsOf, planRouteWithInfo } from '../routing.ts';
import type { AutoDecision } from '../routing.ts';
import { FAULT_HEADER, FAULT_PROVIDER_DOWN, createTrace, previewOf } from '../trace.ts';
import type { TraceAttempt } from '../trace.ts';
import { lastUserText } from '../routing/auto.ts';
import type { ChatOutcome, CacheStatus } from '../usage.ts';
import { charsToTokens, deltaChars, estimateInputTokens } from '../usage/estimate.ts';
import type { InflightTracker } from '../usage/inflight.ts';
import type { UsageWriter } from '../usage/writer.ts';
import { BYPASS_CONTEXT } from '../cache/stage.ts';
import type { CacheHit, CacheStage } from '../cache/stage.ts';
import { entryStorable, hitUsable, wantsJson } from '../guardrails/cache-gate.ts';
import { applyInputGuardrails } from '../guardrails/input.ts';
import { createStreamRewriter, leakCounts, restoreCompletion } from '../guardrails/output.ts';
import { validateResponseFormat } from '../guardrails/response-format.ts';
import { createStreamAccumulator, entryFromCompletion } from '@gatekeeper/semcache';
import { admit, reservedMicrosOf } from './admission.ts';
import {
  NO_TOKENS,
  attemptChat,
  buildUpstreamBody,
  classifyChunk,
  hasContentDelta,
  isRecord,
  tokensFrom,
} from './chat-attempt.ts';
import type { ChatPayload, OpenedStream, Tokens } from './chat-attempt.ts';
import { completionBody, newReplayContext, restoreEntry, sendStreamReplay } from './chat-replay.ts';
import {
  allProvidersUnavailable,
  firstIssue,
  logUpstreamFailure,
  mapUpstreamError,
} from './upstream-errors.ts';
import { runCandidates } from './upstream.ts';
import type { BreakerRegistry } from './upstream.ts';
import { createUsageScopes, round2 } from './usage-scope.ts';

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
  /** One circuit breaker per provider, shared by every route of this replica. */
  breakers: BreakerRegistry;
  /** Per-model latency EWMA, read by `gk/fast`. */
  latency: LatencyTracker;
  /** Where finished requests are recorded; omitted in tests that don't need usage rows. */
  usage?: Pick<UsageWriter, 'enqueue'> | undefined;
  prices?: Pick<PriceBook, 'lookup'> | undefined;
  /** Lets shutdown wait for requests that have not queued their usage row yet. */
  inflight?: InflightTracker | undefined;
  /** Cache stage (exact + semantic); omitted = every request bypasses the cache. */
  cache?: CacheStage | undefined;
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

export function chatRoutes(app: FastifyInstance, opts: ChatRouteOptions): void {
  const { catalogue, config } = opts;
  const { startUsage, errorHandler, scopeOf, emit } = createUsageScopes({
    usage: opts.usage,
    prices: opts.prices,
    inflight: opts.inflight,
    logMessage: 'chat completed',
  });

  const priceOf = (model: ResolvedModel): number => {
    const row = opts.prices?.lookup(model.provider.id, model.upstreamModel, new Date());
    return row ? Number(row.inputMicrosPerMtok) + Number(row.outputMicrosPerMtok) : Infinity;
  };

  app.post(
    '/v1/chat/completions',
    { onRequest: startUsage, errorHandler },
    async (request, reply) => {
      const scope = scopeOf(request);
      const { timer } = scope;
      const log = request.log;
      // Debug-trace keys only; a shared no-op for everyone else (see trace.ts).
      const trace = createTrace(request.auth?.debugTrace === true);
      const flushTrace = (): void => {
        const value = trace.header();
        if (value !== undefined) void reply.header('x-gatekeeper-trace', value);
      };
      // Gateway time is everything that is not upstream wait; `upstream` is omitted when no
      // provider call happened (cache hit, block). Stream values are measured up to the commit.
      const timingHeader = (toCommit: boolean): string => {
        const t = timer.snapshot();
        const desc = toCommit ? ';desc="to-commit"' : '';
        const parts = [
          `gw;dur=${round2(Math.max(0, t.latencyMs - t.upstreamMs)).toFixed(2)}${desc}`,
        ];
        if (upstreamCalled) parts.push(`upstream;dur=${round2(t.upstreamMs).toFixed(2)}${desc}`);
        return parts.join(', ');
      };
      trace.add('auth', trace.mark(), () => ({
        tenant: (request.auth?.tenantId ?? '').slice(0, 8),
        plan: request.auth?.plan ?? '',
        key: request.auth?.keyPrefix ?? '',
      }));
      let resolved: ResolvedModel | undefined;
      // The model whose provider was last actually called (null until a call starts).
      let attributed: ResolvedModel | undefined;
      let route: string | null = null;
      let messages: unknown;
      let stream: boolean | null = null;
      let upstreamCalled = false;
      let attempts = 0;
      let fallback = false;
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
      let cacheStatus: CacheStatus | null = null;
      // Set when the answer came from the cache: usage names the entry's provider/model.
      let cachedHit: CacheHit | undefined;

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
          const entry = cachedHit?.entry;
          // SECTION C HOOK (reconcile): `emit` records usage once and calls `onUsageRecorded`.
          emit(request, scope, {
            provider: entry?.provider ?? attributed?.provider.id ?? null,
            model: entry?.public_model ?? attributed?.publicId ?? null,
            upstream_model: entry
              ? entry.public_model.slice(entry.provider.length + 1)
              : (attributed?.upstreamModel ?? null),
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
            attempts,
            fallback,
            cache: cacheStatus,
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
        const auth = request.auth;
        if (!auth) throw new ApiError(401, 'Unauthenticated.', { code: 'invalid_api_key' });

        let candidates: ResolvedModel[];
        let base: Record<string, unknown>;
        let maxTokens: number;
        let routedAuto: AutoDecision | undefined;
        const needs = needsOf(body);
        const routeStart = trace.mark();
        try {
          const limits = resolveMaxTokens(auth.plan, body);
          maxTokens = limits.maxTokens;
          base = { ...body, ...limits.set };
          for (const field of limits.drop) delete base[field];
          const routed = planRouteWithInfo(
            {
              model: body.model,
              needs,
              plan: auth.plan,
              fallback: request.headers['x-gatekeeper-fallback'] !== 'off',
              messages: body.messages,
            },
            { models: catalogue.list(), price: priceOf, latency: (id) => opts.latency.get(id) },
          );
          candidates = routed.models;
          routedAuto = routed.auto;
        } catch (err) {
          throw err instanceof ApiError ? reject(err) : err;
        }
        resolved = candidates[0];
        trace.add('route', routeStart, () => ({
          requested: body.model,
          needs,
          ...(routedAuto ? { auto: routedAuto } : {}),
          candidates: candidates.map((c) => c.publicId),
        }));

        // The disconnect listener goes up BEFORE admission (which awaits Redis), so a client that
        // leaves meanwhile is seen and no upstream call is made for it.
        const abort = new AbortController();
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) abort.abort();
        });

        // Rate limit + budget reservation, after routing and before the first upstream call. A
        // refusal (429) holds no reservation; an admitted request is settled by `emit` (usage-scope).
        let rateHeaders: Record<string, string>;
        const limitsStart = trace.mark();
        try {
          rateHeaders = await admit({
            request,
            plan: auth.plan,
            candidates,
            body: base,
            at: scope.ts,
            maxTokens,
          });
        } catch (err) {
          if (err instanceof ApiError && err.status === 429) {
            trace.add('limits', limitsStart, () => ({
              allowed: false,
              code: err.code,
              retry_after_s: Number(err.headers['retry-after'] ?? Number.NaN) || null,
            }));
          }
          throw err instanceof ApiError ? reject(err) : err;
        }
        trace.add('limits', limitsStart, () => {
          const remaining = Number(rateHeaders['x-ratelimit-remaining-requests']);
          const reserved = reservedMicrosOf(request);
          return {
            allowed: true,
            remaining: Number.isFinite(remaining) ? remaining : null,
            reserved_micros: reserved === undefined ? null : Number(reserved),
          };
        });
        if (abort.signal.aborted) {
          throw failWith(new UpstreamError('aborted', 'Client disconnected during admission'));
        }
        // Set now so the policy block and response_format errors carry them too; the cache stage
        // overwrites the cache header once it has decided.
        void reply.headers(rateHeaders).header('x-gatekeeper-cache', 'bypass');

        const clientWantsUsage = body.stream_options?.include_usage === true;
        const upstreamHeaders = opts.upstreamHeaders?.(request.headers);

        // Input guardrails: PII is masked for the provider, injection is scored on the raw prompt.
        // The cache keys and the budget reservation stay on the raw body (`base`).
        const guardStart = trace.mark();
        const guard = applyInputGuardrails(body.messages, {
          piiMasking: config.piiMasking,
          injectionThreshold: config.injectionThreshold,
          injectionAction: config.injectionAction,
        });
        const { session } = guard;
        trace.add('guardrails', guardStart, () => ({
          pii: Object.fromEntries(Object.entries(session.counts).filter(([, n]) => n > 0)),
          injection: { score: guard.injection.score, rules: guard.injection.rules },
          blocked: guard.blocked,
          // Without masking the messages are raw, and the header must never carry raw PII.
          masked_preview:
            config.piiMasking || !guard.piiDetected
              ? previewOf(lastUserText(guard.messages))
              : '[masking disabled]',
        }));
        if (guard.injection.rules.length > 0) {
          log.warn(
            { score: guard.injection.score, rules: guard.injection.rules, blocked: guard.blocked },
            'prompt injection signals',
          );
        }
        if (guard.blocked) {
          throw reject(
            new ApiError(400, 'The request was blocked by a content policy.', {
              type: 'invalid_request_error',
              code: 'policy_violation',
              param: null,
              expose: true,
            }),
          );
        }
        const upstreamBase = { ...base, messages: guard.messages };
        const responseFormat = body['response_format'];
        const json = wantsJson(responseFormat);

        // Cache stage: exact, then semantic. A cache problem is never a request problem.
        const cacheStart = trace.mark();
        const cacheCtx = opts.cache
          ? await opts.cache.begin({
              tenantId: auth.tenantId,
              lookupModel: candidates[0]?.publicId ?? body.model,
              body: base,
              noStore: request.headers['x-gatekeeper-cache'] === 'no-store',
              tenantExact: auth.cacheExact,
              tenantSemantic: auth.cacheSemantic,
              piiDetected: guard.piiDetected,
              masking: config.piiMasking,
            })
          : BYPASS_CONTEXT;
        // A stored answer that no longer satisfies this request's response_format is a miss.
        const hit =
          cacheCtx.hit && hitUsable(cacheCtx.hit.entry, session, responseFormat)
            ? cacheCtx.hit
            : undefined;
        const status: CacheStatus = hit ? hit.kind : cacheCtx.hit ? 'miss' : cacheCtx.status;
        cacheStatus = status;
        trace.add('cache', cacheStart, () => {
          const outcome = cacheCtx.semantic;
          // A semantic hit that failed the response_format check is reported as a miss.
          const unusable = cacheCtx.hit?.kind === 'semantic' && !hit;
          const result = unusable ? 'miss' : outcome.result;
          const reason = unusable ? 'unusable_hit' : outcome.reason;
          const similarity =
            result === 'hit' ||
            reason === 'below_threshold' ||
            reason === 'verifier_rejected' ||
            reason === 'verifier_failed' ||
            reason === 'unverifiable' ||
            reason === 'no_verifier' ||
            unusable
              ? outcome.similarity
              : undefined;
          return {
            exact: status === 'bypass' ? 'bypass' : hit?.kind === 'hit' ? 'hit' : 'miss',
            semantic: result,
            ...(result === 'hit' || reason === undefined ? {} : { reason }),
            ...(similarity === undefined
              ? {}
              : {
                  similarity: Math.round(similarity * 1e4) / 1e4,
                  threshold: config.semcacheThreshold,
                }),
            ...(outcome.verifier === undefined
              ? {}
              : {
                  verifier: outcome.verifier,
                  ...(outcome.verifierMs === undefined
                    ? {}
                    : { verifier_ms: Math.round(outcome.verifierMs) }),
                }),
          };
        });
        void reply.header('x-gatekeeper-cache', status);
        if (abort.signal.aborted) {
          throw failWith(new UpstreamError('aborted', 'Client disconnected during cache lookup'));
        }

        if (hit) {
          const { entry } = hit;
          cachedHit = hit;
          tokens = {
            input: entry.usage.prompt_tokens,
            output: entry.usage.completion_tokens,
            cached: null,
          };
          const replay = newReplayContext();
          const outStart = trace.mark();
          const shown = restoreEntry(entry, session, json);
          trace.add('output', outStart, () => ({
            restored: session.placeholders.length,
            leaks: 0,
            format: 'none',
          }));
          const traceValue = trace.header();
          const hitHeaders = {
            ...rateHeaders,
            'x-gatekeeper-provider': entry.provider,
            'x-gatekeeper-model': entry.public_model,
            'x-gatekeeper-cache': status,
            'server-timing': timingHeader(stream === true),
            ...(traceValue === undefined ? {} : { 'x-gatekeeper-trace': traceValue }),
          };
          if (stream !== true) {
            return reply
              .headers(hitHeaders)
              .type('application/json; charset=utf-8')
              .send(completionBody(shown, replay));
          }
          try {
            await sendStreamReplay(
              reply,
              { 'x-request-id': request.id, ...hitHeaders },
              shown,
              replay,
              clientWantsUsage,
              timer,
            );
          } catch (err) {
            if (!(err instanceof SseClosedError)) throw err;
            abort.abort();
            outcome = 'client_aborted';
            errorCode = 'client_closed_request';
          }
          return reply;
        }

        upstreamCalled = true;
        const attemptLog: TraceAttempt[] = [];
        const providerStart = trace.mark();
        const result = await timer.upstream(() =>
          runCandidates<ResolvedModel, ChatPayload>(
            candidates,
            {
              breakers: opts.breakers,
              retry: config.retry,
              deadlineMs: config.upstreamDeadlineMs,
              latency: opts.latency,
              simulateFirstDown:
                auth.debugTrace && request.headers[FAULT_HEADER] === FAULT_PROVIDER_DOWN,
              onAttempt: trace.enabled
                ? (m, outcome, ms) =>
                    attemptLog.push({ model: m.publicId, outcome, ms: Math.round(ms * 100) / 100 })
                : undefined,
              onFailure: (model, error) => {
                if (error.kind !== 'aborted') logUpstreamFailure(log, model.provider.id, error);
              },
              onSkip: (model) =>
                log.warn({ provider: model.provider.id }, 'circuit open; skipping provider'),
            },
            abort.signal,
            (model, signal) =>
              attemptChat(
                model,
                buildUpstreamBody(upstreamBase, model, stream === true),
                {
                  stream: stream === true,
                  clientWantsUsage,
                  idleTimeoutMs: config.upstreamIdleTimeoutMs,
                  headers: upstreamHeaders,
                },
                signal,
              ),
          ),
        );
        attempts = result.attempts;
        trace.add('provider', providerStart, () => ({
          attempts: attemptLog,
          fallback: result.ok && result.index > 0,
        }));
        // Usage names the model that was actually called last; null when no call ran at all.
        attributed = result.model;
        if (!result.ok) {
          resolved = result.model ?? resolved;
          if (!result.error) {
            outcome = 'upstream_error';
            const unavailable = allProvidersUnavailable();
            httpStatus = unavailable.status;
            errorCode = unavailable.code;
            throw unavailable;
          }
          throw failWith(result.error);
        }
        const model = result.model;
        resolved = model;
        fallback = result.index > 0;
        const provider = model.provider.id;
        const served = result.value;

        if (served.kind === 'json') {
          const outStart = trace.mark();
          tokens = tokensFrom(served.json['usage']);
          const restored = restoreCompletion(served.json, session, json);
          const leaks = leakCounts(restored, session);
          if (Object.keys(leaks).length > 0) {
            log.warn({ leaks }, 'possible PII in the model output');
          }
          const format = validateResponseFormat(responseFormat, restored);
          trace.add('output', outStart, () => ({
            restored: session.placeholders.length,
            leaks: Object.values(leaks).reduce((sum, n) => sum + n, 0),
            format: responseFormat === undefined ? 'none' : format.ok ? 'ok' : 'violation',
          }));
          if (!format.ok) {
            log.warn({ reason: format.reason }, 'response violates response_format');
            outcome = 'upstream_error';
            throw new ApiError(
              502,
              'The model response did not match the requested response_format.',
              {
                type: 'api_error',
                code: 'response_format_violation',
                param: null,
                expose: true,
              },
            );
          }
          if (cacheCtx.storable) {
            const entry = entryFromCompletion(served.json, {
              provider,
              publicModel: model.publicId,
            });
            if (entry && entryStorable(entry, session, responseFormat)) {
              cacheCtx.store(model.publicId, entry);
            }
          }
          flushTrace();
          return reply
            .headers(rateHeaders)
            .header('server-timing', timingHeader(false))
            .header('x-gatekeeper-provider', provider)
            .header('x-gatekeeper-model', model.publicId)
            .type('application/json; charset=utf-8')
            .send(session.isEmpty ? served.text : JSON.stringify(restored));
        }

        // Streaming from here on: the first client-visible event is already in `pending`.
        const open: OpenedStream = served.open;
        const { chunks, parser } = open;
        let writer = undefined as SseWriter | undefined;
        let finished = false;
        const out = reply.raw;
        let lastUsage: unknown;
        // With no placeholders issued the upstream bytes are forwarded untouched (no re-serialising).
        const rewriter = session.isEmpty ? undefined : createStreamRewriter(session);
        const accumulator = cacheCtx.storable ? createStreamAccumulator() : undefined;
        let accumulatedChars = 0;
        let accumulating = accumulator !== undefined;
        const accumulate = (chunk: unknown, chars: number): void => {
          if (!accumulator || !accumulating) return;
          accumulatedChars += chars;
          if (accumulatedChars > config.cacheMaxEntryBytes) accumulating = false;
          else accumulator.push(chunk);
        };

        const ensureWriter = (): SseWriter => {
          if (!writer) {
            reply.hijack();
            const traceValue = trace.header();
            out.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
              'x-request-id': request.id,
              ...rateHeaders,
              'x-gatekeeper-provider': provider,
              'x-gatekeeper-model': model.publicId,
              'x-gatekeeper-cache': status,
              'server-timing': timingHeader(true),
              ...(traceValue === undefined ? {} : { 'x-gatekeeper-trace': traceValue }),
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
            if (rewriter) {
              for (const rest of rewriter.flush()) await send(formatData(rest));
            }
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
            accumulate({ choices: [], usage: classified.usage }, event.data.length);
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
          accumulate(classified.json, event.data.length);
          if (rewriter) {
            for (const piece of rewriter.rewrite(classified.json)) await send(formatData(piece));
          } else {
            await send(event.raw);
          }
        };

        try {
          consume: {
            for (const event of open.pending) {
              await processEvent(event);
              if (finished) break consume;
            }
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
          if (accumulator && accumulating && outcome === 'ok' && !abort.signal.aborted) {
            const entry = accumulator.toEntry({ provider, publicModel: model.publicId });
            if (entry && entryStorable(entry, session, responseFormat)) {
              cacheCtx.store(model.publicId, entry);
            }
          }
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
          // Record before the cleanup: the response may already be complete, and shutdown
          // must not find the row missing while the upstream body is still being cancelled.
          finish();
          open.release();
        }
      } catch (err) {
        if (!reply.sent && !reply.raw.headersSent) {
          flushTrace();
          void reply.header('server-timing', timingHeader(false));
        }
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
