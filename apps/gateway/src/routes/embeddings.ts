/**
 * POST /v1/embeddings: OpenAI-compatible embeddings, passed through to one embedding model.
 *
 * Embeddings are not routed across models (vectors from different models are not comparable, so
 * a "fallback" model would silently corrupt a client's index). The call still gets the shared
 * resilience layer: a circuit breaker permit and retries with backoff on the one candidate.
 * Gemini's embedding model gets `dimensions: 768` when the client sends none, keeping the vector
 * size fixed (ADR-011). Usage is recorded like chat, with zero output tokens.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { UpstreamError } from '@gatekeeper/providers';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Catalogue, ResolvedModel } from '../catalogue.ts';
import type { Config } from '../config.ts';
import { ApiError } from '../errors.ts';
import type { LatencyTracker } from '../latency.ts';
import type { PriceBook } from '../pricing/prices.ts';
import type { ChatOutcome } from '../usage.ts';
import type { InflightTracker } from '../usage/inflight.ts';
import type { UsageWriter } from '../usage/writer.ts';
import { admit } from './admission.ts';
import { isRecord, readJsonObject, tokensFrom } from './chat-attempt.ts';
import type { Tokens } from './chat-attempt.ts';
import {
  allProvidersUnavailable,
  firstIssue,
  logUpstreamFailure,
  mapUpstreamError,
} from './upstream-errors.ts';
import { runCandidates } from './upstream.ts';
import type { BreakerRegistry } from './upstream.ts';
import { createUsageScopes, round2 } from './usage-scope.ts';

export const GEMINI_DEFAULT_DIMENSIONS = 768;

export interface EmbeddingsRouteOptions {
  catalogue: Catalogue;
  config: Config;
  breakers: BreakerRegistry;
  latency: LatencyTracker;
  usage?: Pick<UsageWriter, 'enqueue'> | undefined;
  prices?: Pick<PriceBook, 'lookup'> | undefined;
  inflight?: InflightTracker | undefined;
  /** Test hook: extra headers for the upstream request. Never a client passthrough. */
  upstreamHeaders?: ((clientHeaders: IncomingHttpHeaders) => Record<string, string>) | undefined;
}

const embeddingsSchema = z.looseObject({
  model: z.string(),
  input: z.union([
    z.string().min(1),
    z.array(z.string().min(1)).min(1),
    z.array(z.number().int()).min(1),
    z.array(z.array(z.number().int()).min(1)).min(1),
  ]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().int().min(1).optional(),
});

export function embeddingsRoutes(app: FastifyInstance, opts: EmbeddingsRouteOptions): void {
  const { catalogue, config } = opts;
  const { startUsage, errorHandler, scopeOf, emit } = createUsageScopes({
    usage: opts.usage,
    prices: opts.prices,
    inflight: opts.inflight,
    logMessage: 'embeddings completed',
  });

  app.post('/v1/embeddings', { onRequest: startUsage, errorHandler }, async (request, reply) => {
    const scope = scopeOf(request);
    const { timer } = scope;
    const log = request.log;
    let resolved: ResolvedModel | undefined;
    // The model whose provider was last actually called (null until a call starts).
    let attributed: ResolvedModel | undefined;
    let route: string | null = null;
    let upstreamCalled = false;
    let attempts = 0;
    let outcome: ChatOutcome = 'ok';
    let httpStatus = 200;
    let errorCode: string | null = null;
    let tokens: Tokens = { input: null, output: null, cached: null };

    const finish = (): void => {
      if (scope.recorded || !request.auth) return;
      try {
        const t = timer.snapshot();
        emit(request, scope, {
          provider: attributed?.provider.id ?? null,
          model: attributed?.publicId ?? null,
          upstream_model: attributed?.upstreamModel ?? null,
          route,
          stream: false,
          status: outcome,
          http_status: httpStatus,
          input_tokens: tokens.input,
          output_tokens: tokens.input === null ? null : 0,
          cached_input_tokens: null,
          usage_estimated: false,
          ttft_ms: null,
          latency_ms: round2(t.latencyMs),
          upstream_ms: upstreamCalled ? round2(t.upstreamMs) : null,
          downstream_wait_ms: null,
          overhead_ms: round2(t.overheadMs),
          client_aborted: outcome === 'client_aborted',
          error_code: errorCode,
          attempts,
          fallback: false,
          cache: null,
        });
      } catch (err) {
        log.error({ err }, 'failed to record usage');
        scope.release();
      }
    };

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
      const parsed = embeddingsSchema.safeParse(request.body);
      if (!parsed.success) {
        outcome = 'rejected';
        throw firstIssue(parsed.error);
      }
      const body = parsed.data;
      const auth = request.auth;
      if (!auth) throw new ApiError(401, 'Unauthenticated.', { code: 'invalid_api_key' });

      const model = catalogue.resolve(body.model);
      if (!model) {
        outcome = 'rejected';
        throw new ApiError(404, `The model \`${body.model}\` does not exist.`, {
          code: 'model_not_found',
          param: 'model',
        });
      }
      if (model.kind !== 'embedding') {
        outcome = 'rejected';
        throw new ApiError(400, `The model \`${body.model}\` is not an embedding model.`, {
          code: 'model_not_embedding',
          param: 'model',
        });
      }
      resolved = model;

      const upstreamBody: Record<string, unknown> = { ...body, model: model.upstreamModel };
      if (model.provider.id === 'gemini' && body.dimensions === undefined) {
        upstreamBody['dimensions'] = GEMINI_DEFAULT_DIMENSIONS;
      }

      // The disconnect listener goes up BEFORE admission (which awaits Redis), so a client that
      // leaves meanwhile is seen and no upstream call is made for it.
      const abort = new AbortController();
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) abort.abort();
      });

      // Rate limit + budget reservation (embeddings reserve the prompt estimate only). A refusal
      // holds no reservation; an admitted request is settled by `emit` (usage-scope).
      let rateHeaders: Record<string, string>;
      try {
        rateHeaders = await admit({
          request,
          plan: auth.plan,
          candidates: [model],
          body: upstreamBody,
          at: scope.ts,
          maxTokens: null,
        });
      } catch (err) {
        if (err instanceof ApiError) outcome = 'rejected';
        throw err;
      }
      if (abort.signal.aborted) {
        throw failWith(new UpstreamError('aborted', 'Client disconnected during admission'));
      }

      const headers = opts.upstreamHeaders?.(request.headers);
      const embed = model.client.embeddings?.bind(model.client);
      if (!embed) {
        throw new ApiError(400, `The model \`${body.model}\` does not support embeddings.`, {
          code: 'model_not_embedding',
          param: 'model',
        });
      }

      upstreamCalled = true;
      const result = await timer.upstream(() =>
        runCandidates(
          [model],
          {
            breakers: opts.breakers,
            retry: config.retry,
            deadlineMs: config.upstreamDeadlineMs,
            latency: opts.latency,
            onFailure: (m, error) => {
              if (error.kind !== 'aborted') logUpstreamFailure(log, m.provider.id, error);
            },
            onSkip: (m) => log.warn({ provider: m.provider.id }, 'circuit open; skipping provider'),
          },
          abort.signal,
          async (_m, signal) => {
            const started = performance.now();
            const upstream = await embed(upstreamBody, { signal, stream: false, headers });
            if (!upstream.ok) return upstream;
            const headersMs = performance.now() - started;
            try {
              const read = await readJsonObject(upstream);
              return {
                ok: true,
                response: upstream,
                value: read,
                release: () => undefined,
                latencyMs: headersMs,
              };
            } catch (err) {
              if (isUpstreamError(err)) return { ok: false, error: err };
              throw err;
            }
          },
        ),
      );
      attempts = result.attempts;
      attributed = result.model;
      if (!result.ok) {
        if (!result.error) {
          outcome = 'upstream_error';
          const unavailable = allProvidersUnavailable();
          httpStatus = unavailable.status;
          errorCode = unavailable.code;
          throw unavailable;
        }
        throw failWith(result.error);
      }
      tokens = tokensFrom(result.value.json['usage']);
      if (tokens.input === null) {
        const usage = result.value.json['usage'];
        const total = isRecord(usage) ? usage['total_tokens'] : undefined;
        if (typeof total === 'number') tokens = { input: total, output: 0, cached: null };
      }
      return reply
        .headers(rateHeaders)
        .header('x-gatekeeper-provider', model.provider.id)
        .header('x-gatekeeper-model', model.publicId)
        .type('application/json; charset=utf-8')
        .send(result.value.text);
    } catch (err) {
      if (err instanceof ApiError) {
        httpStatus = err.status;
        errorCode = err.code;
      } else if (!reply.sent) {
        httpStatus = 500;
        errorCode = 'internal_error';
      }
      throw err;
    } finally {
      finish();
    }
  });
}

function isUpstreamError(err: unknown): err is UpstreamError {
  return err instanceof UpstreamError;
}
