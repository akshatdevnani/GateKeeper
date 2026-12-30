/**
 * Admission control (Section C): rate limit + budget reservation before the first upstream call,
 * and settlement of that reservation when the request's usage is recorded.
 *
 *  - `admit`: called after auth, validation and routing, and before the first upstream call, by
 *    both chat and embeddings. It reserves the estimated worst-case cost of the request (using
 *    the most expensive candidate, because a fallback may switch model) and throws a 429
 *    `ApiError` when the key is out of tokens or the tenant is out of budget. A refused request
 *    holds nothing, so there is nothing to settle. On success it returns the `x-ratelimit-*`
 *    headers the handler must put on its response (stream and non-stream).
 *  - `onUsageRecorded`: called exactly once per authenticated request, right after its usage
 *    record is built, on every path (success, error, client abort). It settles the reservation
 *    against the real cost, so a failed call gives its whole reservation back.
 */
import type { FastifyRequest } from 'fastify';
import type { PlanName } from '../auth/store.ts';
import type { ResolvedModel } from '../catalogue.ts';
import { ApiError } from '../errors.ts';
import type { Decision, Limits, Reservation } from '../limits/limits.ts';
import type { PriceBook } from '../pricing/prices.ts';
import type { UsageRecord } from '../usage.ts';
import { charsToTokens, estimateImageTokens, estimateInputTokens } from '../usage/estimate.ts';

declare module 'fastify' {
  interface FastifyInstance {
    limits: Limits;
    /** Prices used to size a reservation; undefined in tests without a price book (reserve 0). */
    prices: Pick<PriceBook, 'lookup'> | undefined;
  }
}

export interface AdmissionContext {
  request: FastifyRequest;
  plan: PlanName;
  /** The model(s) that may serve the request, in order (a single entry for embeddings). */
  candidates: readonly ResolvedModel[];
  /** The request body after plan defaults (e.g. `max_tokens`) have been applied. */
  body: Record<string, unknown>;
  /** The request-start time (usage scope): month key, price lookup and budget Retry-After. */
  at: Date;
  /** The effective output-token ceiling that will be sent upstream; null for embeddings. */
  maxTokens: number | null;
}

export type RateHeaders = Record<string, string>;

const MILLION = 1_000_000n;
interface RequestSettlement {
  reservation?: Reservation;
  /** Set when the usage record is built; undefined while the request is still running. */
  cost?: bigint;
  settled?: boolean;
}
const settlements = new WeakMap<FastifyRequest, RequestSettlement>();

function stateOf(request: FastifyRequest): RequestSettlement {
  let state = settlements.get(request);
  if (!state) {
    state = {};
    settlements.set(request, state);
  }
  return state;
}

/** Prompt tokens of an embeddings `input` (string, strings, token ids or arrays of token ids). */
function estimateEmbeddingTokens(input: unknown): number {
  if (typeof input === 'string') return charsToTokens(input.length);
  if (!Array.isArray(input)) return 0;
  let tokens = 0;
  for (const item of input as unknown[]) {
    if (typeof item === 'string') tokens += charsToTokens(item.length);
    else if (Array.isArray(item)) tokens += item.length;
    else tokens += 1;
  }
  return tokens;
}

function estimatePromptTokens(body: Record<string, unknown>, embedding: boolean): number {
  if (embedding) return estimateEmbeddingTokens(body['input']);
  const tools = body['tools'];
  const toolChars = Array.isArray(tools) ? JSON.stringify(tools).length : 0;
  return (
    estimateInputTokens(body['messages']) +
    estimateImageTokens(body['messages']) +
    charsToTokens(toolChars)
  );
}

/**
 * Worst-case cost in micro-dollars: estimated prompt tokens at the input price plus `max_tokens`
 * at the output price (cached-input discounts ignored on purpose), maximised over the candidates.
 * A model without a price counts as free; the boot guard keeps that from happening.
 */
export function estimateReserveMicros(
  candidates: readonly ResolvedModel[],
  prices: Pick<PriceBook, 'lookup'> | undefined,
  promptTokens: number,
  maxTokens: number,
  at: Date,
): bigint {
  let worst = 0n;
  for (const model of candidates) {
    const price = prices?.lookup(model.provider.id, model.upstreamModel, at);
    if (!price) continue;
    const total =
      BigInt(promptTokens) * price.inputMicrosPerMtok +
      BigInt(maxTokens) * price.outputMicrosPerMtok;
    const cost = (total + MILLION - 1n) / MILLION;
    if (cost > worst) worst = cost;
  }
  return worst;
}

function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(3))}s`;
}

function headersOf(limit: number, remaining: number, resetMs: number): RateHeaders {
  return {
    'x-ratelimit-limit-requests': String(limit),
    'x-ratelimit-remaining-requests': String(Math.max(0, remaining)),
    'x-ratelimit-reset-requests': seconds(resetMs),
  };
}

function refusal(decision: Extract<Decision, { allowed: false }>): ApiError {
  const retryAfter = String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
  const headers = {
    'retry-after': retryAfter,
    ...headersOf(decision.limit, decision.remaining, decision.resetMs),
  };
  if (decision.reason === 'budget') {
    return new ApiError(429, 'The monthly budget for this account is exhausted.', {
      type: 'insufficient_quota',
      code: 'budget_exceeded',
      headers,
      expose: true,
    });
  }
  return new ApiError(
    429,
    `Rate limit reached for requests. Retry in ${retryAfter} second${retryAfter === '1' ? '' : 's'}.`,
    { type: 'rate_limit_error', code: 'rate_limit_exceeded', headers, expose: true },
  );
}

export function reservedMicrosOf(request: FastifyRequest): bigint | undefined {
  return settlements.get(request)?.reservation?.reservedMicros;
}

export async function admit(ctx: AdmissionContext): Promise<RateHeaders> {
  const { request } = ctx;
  const auth = request.auth;
  if (!auth) return {};
  const server = request.server;
  const reserveMicros = estimateReserveMicros(
    ctx.candidates,
    server.prices,
    estimatePromptTokens(ctx.body, ctx.maxTokens === null),
    ctx.maxTokens ?? 0,
    ctx.at,
  );
  const decision = await server.limits.admit({
    tenantId: auth.tenantId,
    keyId: auth.keyId,
    rpm: auth.rpm,
    burst: auth.burst,
    budgetMicros: auth.monthlyBudgetMicros,
    reserveMicros,
    at: ctx.at,
  });
  if (!decision.allowed) throw refusal(decision);
  const state = stateOf(request);
  state.reservation = decision.reservation;
  if (state.cost !== undefined) {
    // The request was recorded (client abandoned it) while admission was still running: nothing
    // will settle it later, so give the reservation straight back and refuse to go upstream.
    state.settled = true;
    server.limits.settle(decision.reservation, 0n);
    throw new ApiError(499, 'Client closed request.', { code: 'client_closed_request' });
  }
  return headersOf(decision.limit, decision.remaining, decision.resetMs);
}

/**
 * Settlement is order-independent: it happens exactly once, when both the reservation and the
 * final cost are known, whichever arrives last (the abandon timer can record a request before a
 * slow admission returns).
 */
export function onUsageRecorded(
  request: FastifyRequest,
  record: UsageRecord,
  costMicros: bigint,
): void {
  void record;
  const state = stateOf(request);
  if (state.cost !== undefined) return;
  state.cost = costMicros;
  if (state.reservation && !state.settled) {
    state.settled = true;
    request.server.limits.settle(state.reservation, costMicros);
  }
}
