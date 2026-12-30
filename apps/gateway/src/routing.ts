/**
 * The router (ADR-031): a pure function from "what the client asked for" to an ordered candidate
 * list. The fallback loop tries the candidates in order, so this is where routing policy lives:
 *
 *  - an explicit model id routes to that model first, then to same-tier models on other
 *    providers that can do what the request needs (tools, JSON output, images), cheapest first;
 *    the client can switch that off with `x-gatekeeper-fallback: off`;
 *  - `gk/cheap`, `gk/fast` and `gk/smart` pick from every model the plan allows;
 *  - `gk/auto` scores the prompt (ADR-042): large tier for complex prompts, small otherwise, the
 *    other tier as fallback;
 *  - plan tiers are enforced here (403), and the list is capped so one request cannot fan out
 *    across the whole catalogue.
 *
 * No I/O and no clock: prices and latencies come in through `RouterDeps`, so it is trivially
 * unit-testable.
 */
import { ApiError } from './errors.ts';
import { complexityOf } from './routing/auto.ts';
import type { Complexity } from './routing/auto.ts';
import type { Capabilities } from './models.ts';
import { PLANS } from './plans.ts';
import type { Tier } from './plans.ts';
import type { PlanName } from './auth/store.ts';

export const ALIASES = ['gk/cheap', 'gk/fast', 'gk/smart', 'gk/auto'] as const;
export type Alias = (typeof ALIASES)[number];

/** Upper bound on candidates per request (each may cost up to `RETRY_MAX + 1` upstream calls). */
export const MAX_CANDIDATES = 4;

export type RouteNeeds = Capabilities;

/** The slice of a catalogue entry the router reads. */
export interface RoutableModel {
  readonly publicId: string;
  readonly provider: { readonly id: string };
  readonly kind: 'chat' | 'embedding';
  readonly tier: Tier;
  readonly capabilities: Capabilities;
}

export interface RouterDeps<M extends RoutableModel> {
  readonly models: readonly M[];
  /** Blended list price (input + output, micro-dollars per Mtok); Infinity when unknown. */
  price(model: M): number;
  /** EWMA milliseconds to first byte for a public model id, if known. */
  latency(publicId: string): number | undefined;
}

export interface RouteRequest {
  readonly model: string;
  readonly needs: RouteNeeds;
  readonly plan: PlanName;
  /** False when the client sent `x-gatekeeper-fallback: off`. */
  readonly fallback: boolean;
  /** The request's messages; only `gk/auto` reads them. */
  readonly messages?: readonly unknown[] | undefined;
}

/** A `gk/auto` decision, for the debug trace (`reasons` may include `plan_small_only`). */
export type AutoDecision = Complexity;

export interface RouteResult<M> {
  readonly models: M[];
  readonly auto?: AutoDecision;
}

export function isAlias(model: string): model is Alias {
  return (ALIASES as readonly string[]).includes(model);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What the request needs from a model, read from the body. */
export function needsOf(body: Record<string, unknown>): RouteNeeds {
  const tools = Array.isArray(body['tools']) && body['tools'].length > 0;
  const format = body['response_format'];
  const formatType = isRecord(format) ? format['type'] : undefined;
  const json = formatType === 'json_object' || formatType === 'json_schema';
  const messages: unknown[] = Array.isArray(body['messages'])
    ? (body['messages'] as unknown[])
    : [];
  const vision = messages.some((message) => {
    const content = isRecord(message) ? message['content'] : undefined;
    return (
      Array.isArray(content) &&
      (content as unknown[]).some((part) => isRecord(part) && part['type'] === 'image_url')
    );
  });
  return { tools, json, vision };
}

function satisfies(model: RoutableModel, needs: RouteNeeds): boolean {
  const have = model.capabilities;
  return (
    (!needs.tools || have.tools) && (!needs.json || have.json) && (!needs.vision || have.vision)
  );
}

/** Stable sort by a numeric key; unknown (`undefined`) keys sort last. */
function sortBy<M>(items: readonly M[], key: (m: M) => number | undefined): M[] {
  return items
    .map((item, index) => ({ item, index, k: key(item) }))
    .sort((a, b) => {
      if (a.k !== b.k) {
        if (a.k === undefined) return 1;
        if (b.k === undefined) return -1;
        return a.k < b.k ? -1 : 1;
      }
      return a.index - b.index;
    })
    .map((x) => x.item);
}

export function planRoute<M extends RoutableModel>(
  request: RouteRequest,
  deps: RouterDeps<M>,
): M[] {
  return planRouteWithInfo(request, deps).models;
}

/** Same as `planRoute`, plus the `gk/auto` decision when that alias was requested. */
export function planRouteWithInfo<M extends RoutableModel>(
  request: RouteRequest,
  deps: RouterDeps<M>,
): RouteResult<M> {
  const allowedTiers = PLANS[request.plan].tiers;
  const chat = deps.models.filter((m) => m.kind === 'chat');
  const price = (m: M): number | undefined => {
    const p = deps.price(m);
    return Number.isFinite(p) ? p : undefined;
  };
  const eligible = chat.filter((m) => allowedTiers.includes(m.tier) && satisfies(m, request.needs));

  if (isAlias(request.model)) {
    let ordered: M[];
    let auto: AutoDecision | undefined;
    switch (request.model) {
      case 'gk/cheap':
        ordered = sortBy(eligible, price);
        break;
      case 'gk/fast':
        // Known latency first (fastest first); ties, and every unknown, fall back to price.
        ordered = sortBy(sortBy(eligible, price), (m) => deps.latency(m.publicId));
        break;
      case 'gk/smart': {
        // Large tier when the plan allows one; otherwise the plan's small models (documented).
        const large = eligible.filter((m) => m.tier === 'large');
        ordered = sortBy(large.length > 0 ? large : eligible, price);
        break;
      }
      case 'gk/auto': {
        // Chosen tier first, cheapest first; the other tier follows as the fallback.
        const scored = complexityOf(request.messages ?? [], request.needs);
        const planHasLarge = allowedTiers.includes('large');
        const reasons =
          scored.tier === 'large' && !planHasLarge
            ? [...scored.reasons, 'plan_small_only']
            : scored.reasons;
        const tier: Tier = scored.tier === 'large' && planHasLarge ? 'large' : 'small';
        auto = { score: scored.score, tier, reasons };
        ordered = [
          ...sortBy(
            eligible.filter((m) => m.tier === tier),
            price,
          ),
          ...sortBy(
            eligible.filter((m) => m.tier !== tier),
            price,
          ),
        ];
        break;
      }
    }
    if (ordered.length === 0) {
      throw new ApiError(
        400,
        `No model available to the ${request.plan} plan can serve \`${request.model}\` for this request.`,
        { code: 'no_capable_model', param: 'model' },
      );
    }
    const models = ordered.slice(0, MAX_CANDIDATES);
    return auto ? { models, auto } : { models };
  }

  const requested = deps.models.find((m) => m.publicId === request.model);
  if (!requested) {
    throw new ApiError(404, `The model \`${request.model}\` does not exist.`, {
      code: 'model_not_found',
      param: 'model',
    });
  }
  if (requested.kind !== 'chat') {
    throw new ApiError(400, `The model \`${request.model}\` is not a chat model.`, {
      code: 'model_not_chat',
      param: 'model',
    });
  }
  if (!allowedTiers.includes(requested.tier)) {
    throw new ApiError(
      403,
      `The ${request.plan} plan cannot use the ${requested.tier}-tier model \`${request.model}\`.`,
      { code: 'model_not_allowed', param: 'model' },
    );
  }
  if (!request.fallback) return { models: [requested] };
  const substitutes = sortBy(
    eligible.filter((m) => m.tier === requested.tier && m.provider.id !== requested.provider.id),
    price,
  );
  return { models: [requested, ...substitutes].slice(0, MAX_CANDIDATES) };
}
