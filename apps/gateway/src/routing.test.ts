import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.ts';
import { ALIASES, MAX_CANDIDATES, needsOf, planRoute, planRouteWithInfo } from './routing.ts';
import type { RoutableModel, RouteNeeds } from './routing.ts';
import type { PlanName } from './auth/store.ts';

const ALL: RouteNeeds = { tools: true, json: true, vision: true };
const NONE: RouteNeeds = { tools: false, json: false, vision: false };

function model(
  publicId: string,
  tier: 'small' | 'large',
  extra: Partial<RoutableModel> = {},
): RoutableModel {
  return {
    publicId,
    provider: { id: publicId.split('/')[0] ?? publicId },
    kind: 'chat',
    tier,
    capabilities: ALL,
    ...extra,
  };
}

const PRICES: Record<string, number> = {
  'mock/s': 3,
  'mockb/s': 2,
  'groq/s': 1,
  'gem/s': 4,
  'anth/s': 5,
  'groq/l': 10,
  'anth/l': 8,
};

const MODELS: RoutableModel[] = [
  model('mock/s', 'small'),
  model('mockb/s', 'small'),
  model('groq/s', 'small'),
  model('gem/s', 'small'),
  model('anth/s', 'small', { capabilities: { tools: true, json: false, vision: false } }),
  model('groq/l', 'large'),
  model('anth/l', 'large'),
  model('mock/embed', 'small', { kind: 'embedding' }),
];

function route(
  requested: string,
  options: {
    plan?: PlanName;
    needs?: Partial<RouteNeeds>;
    fallback?: boolean;
    latency?: Record<string, number>;
    models?: RoutableModel[];
  } = {},
): string[] {
  return planRoute(
    {
      model: requested,
      plan: options.plan ?? 'internal',
      needs: { tools: false, json: false, vision: false, ...options.needs },
      fallback: options.fallback ?? true,
    },
    {
      models: options.models ?? MODELS,
      price: (m) => PRICES[m.publicId] ?? Infinity,
      latency: (id) => options.latency?.[id],
    },
  ).map((m) => m.publicId);
}

function errorOf(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected an ApiError');
}

describe('explicit model', () => {
  it('routes to the model first, then same-tier models on other providers, cheapest first', () => {
    expect(route('mock/s')).toEqual(['mock/s', 'groq/s', 'mockb/s', 'gem/s']);
    expect(route('groq/l')).toEqual(['groq/l', 'anth/l']);
  });

  it('never substitutes a model from the same provider or of another tier', () => {
    const only = [model('groq/a', 'small'), model('groq/b', 'small'), model('anth/l', 'large')];
    expect(route('groq/a', { models: only })).toEqual(['groq/a']);
  });

  it('only fails over to models that can do what the request needs', () => {
    const list = [
      model('mock/s', 'small'),
      model('anth/s', 'small', { capabilities: { tools: true, json: false, vision: false } }),
      model('groq/s', 'small'),
    ];
    expect(route('mock/s', { models: list })).toEqual(['mock/s', 'groq/s', 'anth/s']);
    expect(route('mock/s', { models: list, needs: { json: true } })).toEqual(['mock/s', 'groq/s']);
    expect(route('mock/s', { models: list, needs: { tools: true } })).toContain('anth/s');
    const noVision = [
      model('a/x', 'small'),
      model('b/y', 'small', { capabilities: { tools: true, json: true, vision: false } }),
    ];
    expect(route('a/x', { models: noVision, needs: { vision: true } })).toEqual(['a/x']);
  });

  it('opts out of fallbacks with fallback=false', () => {
    expect(route('mock/s', { fallback: false })).toEqual(['mock/s']);
  });

  it('caps the list at four candidates', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((p) => model(`${p}/m`, 'small'));
    expect(MAX_CANDIDATES).toBe(4);
    expect(route('a/m', { models: many })).toHaveLength(4);
    expect(route('gk/cheap', { models: many })).toHaveLength(4);
  });

  it('404s an unknown model and 400s an embedding model', () => {
    expect(errorOf(() => route('nope/x'))).toMatchObject({ status: 404, code: 'model_not_found' });
    expect(errorOf(() => route('mock/embed'))).toMatchObject({
      status: 400,
      code: 'model_not_chat',
    });
  });
});

describe('plan tiers', () => {
  it('403s a large-tier model on a small-tier plan, for every such plan', () => {
    for (const plan of ['free'] as const) {
      expect(errorOf(() => route('groq/l', { plan }))).toMatchObject({
        status: 403,
        code: 'model_not_allowed',
      });
    }
    expect(route('groq/l', { plan: 'pro' })[0]).toBe('groq/l');
  });

  it('never routes a small-tier plan to a large model through an alias', () => {
    for (const alias of ALIASES) {
      expect(route(alias, { plan: 'free' }).every((id) => id.endsWith('/s'))).toBe(true);
    }
  });
});

describe('aliases', () => {
  it('gk/cheap orders by price', () => {
    expect(route('gk/cheap')).toEqual(['groq/s', 'mockb/s', 'mock/s', 'gem/s']);
  });

  it('gk/fast orders by EWMA latency, unknown last (by price)', () => {
    const latency = { 'gem/s': 50, 'mock/s': 120 };
    expect(route('gk/fast', { latency })).toEqual(['gem/s', 'mock/s', 'groq/s', 'mockb/s']);
    expect(route('gk/fast')).toEqual(['groq/s', 'mockb/s', 'mock/s', 'gem/s']);
  });

  it('gk/smart uses large-tier models when the plan allows them, otherwise small ones', () => {
    expect(route('gk/smart')).toEqual(['anth/l', 'groq/l']);
    expect(route('gk/smart', { plan: 'free' })).toEqual(['groq/s', 'mockb/s', 'mock/s', 'gem/s']);
  });

  it('respects capabilities and fails clearly when nothing qualifies', () => {
    expect(route('gk/cheap', { needs: { json: true } })).not.toContain('anth/s');
    const none = [
      model('a/x', 'small', { capabilities: { tools: false, json: false, vision: false } }),
    ];
    expect(
      errorOf(() => route('gk/cheap', { models: none, needs: { tools: true } })),
    ).toMatchObject({
      status: 400,
      code: 'no_capable_model',
    });
  });

  it('ignores embedding models and unpriced models sort last', () => {
    expect(route('gk/cheap')).not.toContain('mock/embed');
    const unpriced = [model('x/u', 'small'), model('groq/s', 'small')];
    expect(route('gk/cheap', { models: unpriced })).toEqual(['groq/s', 'x/u']);
  });
});

describe('gk/auto', () => {
  const HARD = [
    { role: 'user', content: 'Prove step by step that the algorithm terminates. Why does it?' },
  ];
  const EASY = [{ role: 'user', content: 'What is the capital of France?' }];
  const auto = (messages: unknown[], options: Parameters<typeof route>[1] = {}): string[] =>
    planRouteWithInfo(
      {
        model: 'gk/auto',
        plan: options.plan ?? 'internal',
        needs: { tools: false, json: false, vision: false, ...options.needs },
        fallback: true,
        messages,
      },
      {
        models: options.models ?? MODELS,
        price: (m) => PRICES[m.publicId] ?? Infinity,
        latency: () => undefined,
      },
    ).models.map((m) => m.publicId);
  const decision = (messages: unknown[], plan: PlanName) =>
    planRouteWithInfo(
      {
        model: 'gk/auto',
        plan,
        needs: { tools: false, json: false, vision: false },
        fallback: true,
        messages,
      },
      { models: MODELS, price: (m) => PRICES[m.publicId] ?? Infinity, latency: () => undefined },
    ).auto;

  it('puts the chosen tier first (cheapest first) and the other tier after it', () => {
    expect(auto(HARD)).toEqual(['anth/l', 'groq/l', 'groq/s', 'mockb/s']);
    expect(auto(EASY)).toEqual(['groq/s', 'mockb/s', 'mock/s', 'gem/s']);
  });

  it('keeps small-only plans on small models and says why', () => {
    expect(auto(HARD, { plan: 'free' }).every((id) => id.endsWith('/s'))).toBe(true);
    expect(decision(HARD, 'free')).toMatchObject({ tier: 'small' });
    expect(decision(HARD, 'free')?.reasons).toContain('plan_small_only');
    expect(decision(EASY, 'free')?.reasons).not.toContain('plan_small_only');
  });

  it('only reports a decision for gk/auto', () => {
    const info = planRouteWithInfo(
      { model: 'gk/cheap', plan: 'internal', needs: ALL, fallback: true },
      { models: MODELS, price: () => 1, latency: () => undefined },
    );
    expect(info.auto).toBeUndefined();
  });

  it('filters by capability and fails clearly when nothing qualifies', () => {
    expect(auto(EASY, { needs: { json: true } })).not.toContain('anth/s');
    const none = [model('a/x', 'small', { capabilities: NONE })];
    expect(errorOf(() => auto(EASY, { models: none, needs: { tools: true } }))).toMatchObject({
      status: 400,
      code: 'no_capable_model',
    });
  });

  it('falls back to the other tier when the chosen one has no capable model', () => {
    const list = [model('a/s', 'small'), model('b/l', 'large')];
    expect(auto(EASY, { models: list })).toEqual(['a/s', 'b/l']);
    const onlyLarge = [model('b/l', 'large')];
    expect(auto(EASY, { models: onlyLarge })).toEqual(['b/l']);
  });
});

describe('needsOf', () => {
  it('reads tools, JSON output and images from the body', () => {
    expect(needsOf({ messages: [{ role: 'user', content: 'hi' }] })).toEqual({
      tools: false,
      json: false,
      vision: false,
    });
    expect(needsOf({ tools: [{ type: 'function' }], messages: [] }).tools).toBe(true);
    expect(needsOf({ tools: [], messages: [] }).tools).toBe(false);
    expect(needsOf({ response_format: { type: 'json_schema' }, messages: [] }).json).toBe(true);
    expect(needsOf({ response_format: { type: 'text' }, messages: [] }).json).toBe(false);
    expect(
      needsOf({
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }],
      }).vision,
    ).toBe(true);
  });
});
