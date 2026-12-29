/**
 * Per-request accounting shared by the chat and embeddings routes: one usage record per
 * authenticated request, however it ends. The scope is created by a route-level hook once auth
 * has passed (so the start time covers body upload), and the single `emit` below is where a
 * request is recorded exactly once, whichever path gets there first (handler, error handler, or
 * the abandon timer for a client that vanished mid-upload).
 *
 * `emit` is also the one place Section C settles the budget reservation: see `onUsageRecorded`.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { replyWithError, sentError } from '../errors.ts';
import type { PriceBook } from '../pricing/prices.ts';
import { RequestTimer } from '../timing.ts';
import { recordUsage } from '../usage.ts';
import type { ChatOutcome, UsageRecord } from '../usage.ts';
import type { InflightTracker } from '../usage/inflight.ts';
import type { UsageWriter } from '../usage/writer.ts';
import { onUsageRecorded } from './admission.ts';

/** Per-request accounting state, created once auth has passed and before the body is parsed. */
export interface UsageScope {
  ts: Date;
  rowUid: string;
  timer: RequestTimer;
  /** Once-only guard: the handler, the error handler and the abandon timer all race to record. */
  recorded: boolean;
  release: () => void;
}

export type FinalRecord = Omit<
  UsageRecord,
  'ts' | 'row_uid' | 'request_id' | 'tenant_id' | 'key_id'
>;

export interface UsageScopeOptions {
  usage?: Pick<UsageWriter, 'enqueue'> | undefined;
  prices?: Pick<PriceBook, 'lookup'> | undefined;
  inflight?: InflightTracker | undefined;
  /** Log message of the per-request record, e.g. `chat completed`. */
  logMessage: string;
}

// If the client vanishes before the handler runs (mid-upload) nothing else records the request.
const ABANDON_GRACE_MS = 5000;

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export function createUsageScopes(opts: UsageScopeOptions): {
  /** Route-level `onRequest` hook. */
  startUsage: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Route-level error handler: records body-parser failures, then replies. */
  errorHandler: (
    error: Parameters<typeof replyWithError>[0],
    request: FastifyRequest,
    reply: FastifyReply,
  ) => void;
  /** The scope for this request (a throwaway one in tests that bypass the hook). */
  scopeOf: (request: FastifyRequest) => UsageScope;
  emit: (request: FastifyRequest, scope: UsageScope, record: FinalRecord) => void;
} {
  const scopes = new WeakMap<FastifyRequest, UsageScope>();

  /** Records the request exactly once, whichever path gets here first. Never throws. */
  const emit = (request: FastifyRequest, scope: UsageScope, record: FinalRecord): void => {
    if (scope.recorded) return;
    scope.recorded = true;
    try {
      const auth = request.auth;
      if (!auth) return;
      const full: UsageRecord = {
        ...record,
        ts: scope.ts,
        row_uid: scope.rowUid,
        request_id: request.id,
        tenant_id: auth.tenantId,
        key_id: auth.keyId,
      };
      const costMicros = recordUsage(
        { log: request.log, writer: opts.usage, prices: opts.prices, message: opts.logMessage },
        full,
      );
      // Section C hook: reconcile the budget reservation against the actual cost.
      onUsageRecorded(request, full, costMicros);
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
      attempts: 0,
      fallback: false,
      cache: null,
    });
  };

  // Runs after the scope's auth hook and before the body is read, so the start time covers body
  // upload and an authenticated request is always accounted for.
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

  const scopeOf = (request: FastifyRequest): UsageScope =>
    scopes.get(request) ?? {
      ts: new Date(),
      rowUid: randomUUID(),
      timer: new RequestTimer(),
      recorded: false,
      release: () => undefined,
    };

  return { startUsage, errorHandler, scopeOf, emit };
}
