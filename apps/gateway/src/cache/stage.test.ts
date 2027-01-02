import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExactCache, SemanticCache } from '@gatekeeper/semcache';
import { createCacheStage } from './stage.ts';
import type { CacheRequest } from './stage.ts';
import type { Verdict, Verifier } from './verifier.ts';

const request: CacheRequest = {
  tenantId: 't1',
  lookupModel: 'mock/mock-small',
  body: {
    messages: [{ role: 'user', content: 'hi there' }],
    temperature: 0,
    max_tokens: 10,
  },
  noStore: false,
  tenantExact: true,
  tenantSemantic: true,
  piiDetected: false,
  masking: true,
};

const embed = vi.fn<(text: string, timeoutMs: number) => Promise<number[] | null>>(() =>
  Promise.resolve([0.5]),
);
const embedder = { model: 'mock/mock-embed', embed };
const entry = {
  v: 1 as const,
  model: 'm',
  content: 'hello',
  finish_reason: 'stop' as const,
  usage: { prompt_tokens: 1, completion_tokens: 1 },
  provider: 'mock',
  public_model: 'mock/mock-small',
};

const verify = vi.fn<Verifier['verify']>(() => Promise.resolve('same'));
const sameVerifier: Verifier = { model: 'groq/judge', verify };

beforeEach(() => {
  embed.mockClear();
  verify.mockReset();
  verify.mockResolvedValue('same');
});

function stage(
  semantic: Partial<SemanticCache>,
  redisHealthy = true,
  lookupTimeoutMs = 50,
  exactHit: typeof entry | null = null,
  verifier: Verifier | null = sameVerifier,
) {
  const warn = vi.fn();
  const get = vi.fn<(tenant: string, key: string) => Promise<typeof entry | null>>(() =>
    Promise.resolve(exactHit),
  );
  const set = vi.fn(() => Promise.resolve());
  const exact = { get, set } as unknown as ExactCache;
  return {
    warn,
    get,
    set,
    stage: createCacheStage({
      exact,
      semantic: semantic as SemanticCache,
      embedder,
      redisHealthy: () => redisHealthy,
      maxTemperature: 0.2,
      threshold: 0.95,
      embedTimeoutMs: 80,
      verifier: verifier ?? undefined,
      verifierTimeoutMs: 80,
      lookupTimeoutMs,
      log: { warn },
    }),
  };
}

describe('cache stage', () => {
  it('treats a failing semantic lookup as a miss and logs it', async () => {
    const nearest = vi.fn(() => Promise.reject(new Error('db down')));
    const { stage: s, warn } = stage({ nearest });
    const ctx = await s.begin(request);
    expect(ctx.status).toBe('miss');
    expect(ctx.hit).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('gives up on a stalled semantic lookup after the deadline', async () => {
    const nearest = vi.fn(() => new Promise<never>(() => undefined));
    const { stage: s, warn } = stage({ nearest });
    const started = Date.now();
    const ctx = await s.begin(request);
    expect(ctx.status).toBe('miss');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('uses only the semantic cache while Redis is unhealthy', async () => {
    const nearest = vi.fn(() => Promise.resolve(null));
    const { stage: s, get } = stage({ nearest }, false);
    expect((await s.begin(request)).status).toBe('miss');
    expect(get).not.toHaveBeenCalled();
    expect(nearest).toHaveBeenCalledOnce();
  });

  it('skips the semantic cache for PII prompts even when masking is off', async () => {
    const nearest = vi.fn();
    const { stage: s } = stage({ nearest });
    const ctx = await s.begin({ ...request, piiDetected: true, masking: false });
    expect(nearest).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(ctx.status).toBe('miss');
  });

  it('keys the exact cache by masking policy', async () => {
    const { stage: s, get } = stage({ nearest: vi.fn(() => Promise.resolve(null)) });
    await s.begin(request);
    await s.begin({ ...request, masking: false });
    const [first, second] = get.mock.calls.map((c) => c[1]);
    expect(first).toBeDefined();
    expect(first).not.toBe(second);
  });

  it('close() waits for in-flight stores and refuses new ones', async () => {
    let release: () => void = () => undefined;
    const { stage: s, set } = stage({ nearest: vi.fn(() => Promise.resolve(null)) });
    set.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const ctx = await s.begin(request);
    ctx.store('mock/mock-small', entry);
    let done = false;
    const closing = s.close(1000).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    await closing;
    expect(done).toBe(true);
    ctx.store('mock/mock-small', entry);
    expect(set).toHaveBeenCalledOnce();
  });

  it('close() gives up after the cap', async () => {
    const { stage: s, set } = stage({ nearest: vi.fn(() => Promise.resolve(null)) });
    set.mockImplementation(() => new Promise<void>(() => undefined));
    const ctx = await s.begin(request);
    ctx.store('mock/mock-small', entry);
    const started = Date.now();
    await s.close(50);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('semantic outcome (trace reason)', () => {
  const row = { id: 'r1', similarity: 0.97, entry, aboveThreshold: true, promptText: 'cached q' };

  it('reports a hit with its similarity and the verifier verdict', async () => {
    const { stage: s } = stage({
      nearest: vi.fn(() => Promise.resolve(row)),
      recordHit: vi.fn(() => Promise.resolve()),
    });
    const ctx = await s.begin(request);
    expect(ctx.semantic).toMatchObject({ result: 'hit', similarity: 0.97, verifier: 'same' });
    expect(ctx.semantic.verifierMs).toBeTypeOf('number');
    expect(ctx.status).toBe('semantic');
    expect(verify).toHaveBeenCalledWith('cached q', 'hi there', 80);
  });

  it.each([
    ['different', 'verifier_rejected'],
    ['error', 'verifier_failed'],
  ] as [Verdict, string][])('a %s verdict is a miss (%s)', async (verdict, reason) => {
    verify.mockResolvedValueOnce(verdict);
    const recordHit = vi.fn(() => Promise.resolve());
    const ctx = await stage({ nearest: vi.fn(() => Promise.resolve(row)), recordHit }).stage.begin(
      request,
    );
    expect(ctx.status).toBe('miss');
    expect(ctx.hit).toBeUndefined();
    expect(ctx.semantic).toMatchObject({
      result: 'miss',
      reason,
      similarity: 0.97,
      verifier: verdict,
    });
    expect(recordHit).not.toHaveBeenCalled();
  });

  it('a row without prompt_text is unverifiable and the judge is not called', async () => {
    const nearest = vi.fn(() => Promise.resolve({ ...row, promptText: null }));
    const ctx = await stage({ nearest }).stage.begin(request);
    expect(ctx.status).toBe('miss');
    expect(ctx.semantic).toEqual({ result: 'miss', reason: 'unverifiable', similarity: 0.97 });
    expect(verify).not.toHaveBeenCalled();
  });

  it('never serves a candidate when no verifier is configured', async () => {
    const nearest = vi.fn(() => Promise.resolve(row));
    const ctx = await stage({ nearest }, true, 50, null, null).stage.begin(request);
    expect(ctx.status).toBe('miss');
    expect(ctx.semantic).toEqual({ result: 'miss', reason: 'no_verifier', similarity: 0.97 });
  });

  it('does not call the judge below the threshold', async () => {
    const nearest = vi.fn(() =>
      Promise.resolve({ ...row, similarity: 0.8, entry: null, aboveThreshold: false }),
    );
    await stage({ nearest }).stage.begin(request);
    expect(verify).not.toHaveBeenCalled();
  });

  it('stores the embedded text with the entry', async () => {
    const insert = vi.fn(() => Promise.resolve('id'));
    const s = stage({ nearest: vi.fn(() => Promise.resolve(null)), insert }).stage;
    (await s.begin(request)).store('mock/mock-small', entry);
    await s.close(500);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ promptText: 'hi there' }));
  });

  it('reports below_threshold with the nearest similarity', async () => {
    const nearest = vi.fn(() =>
      Promise.resolve({
        id: 'r1',
        similarity: 0.7771,
        entry: null,
        aboveThreshold: false,
        promptText: 'q',
      }),
    );
    const ctx = await stage({ nearest }).stage.begin(request);
    expect(ctx.semantic).toEqual({ result: 'miss', reason: 'below_threshold', similarity: 0.7771 });
    expect(ctx.status).toBe('miss');
  });

  it('reports no_entry for an empty scope', async () => {
    const ctx = await stage({ nearest: vi.fn(() => Promise.resolve(null)) }).stage.begin(request);
    expect(ctx.semantic).toEqual({ result: 'miss', reason: 'no_entry' });
  });

  it('reports embed_failed when the embedder returns null', async () => {
    embed.mockResolvedValueOnce(null);
    const nearest = vi.fn();
    const ctx = await stage({ nearest }).stage.begin(request);
    expect(ctx.semantic).toEqual({ result: 'miss', reason: 'embed_failed' });
    expect(nearest).not.toHaveBeenCalled();
  });

  it('reports lookup_failed on an error, a stall, and an unreadable stored answer', async () => {
    const failing = stage({ nearest: vi.fn(() => Promise.reject(new Error('db down'))) });
    expect((await failing.stage.begin(request)).semantic).toEqual({
      result: 'miss',
      reason: 'lookup_failed',
    });
    const stalled = stage({ nearest: vi.fn(() => new Promise<never>(() => undefined)) });
    expect((await stalled.stage.begin(request)).semantic.reason).toBe('lookup_failed');
    const corrupt = vi.fn(() =>
      Promise.resolve({
        id: 'r1',
        similarity: 0.99,
        entry: null,
        aboveThreshold: true,
        promptText: 'q',
      }),
    );
    expect((await stage({ nearest: corrupt }).stage.begin(request)).semantic.reason).toBe(
      'lookup_failed',
    );
  });

  it('reports skipped/exact_hit and does not embed when the exact cache answered', async () => {
    const nearest = vi.fn();
    const ctx = await stage({ nearest }, true, 50, entry).stage.begin(request);
    expect(ctx.status).toBe('hit');
    expect(ctx.semantic).toEqual({ result: 'skipped', reason: 'exact_hit' });
    expect(embed).not.toHaveBeenCalled();
  });

  it('reports skipped/pii for PII prompts', async () => {
    const ctx = await stage({ nearest: vi.fn() }).stage.begin({ ...request, piiDetected: true });
    expect(ctx.semantic).toEqual({ result: 'skipped', reason: 'pii' });
  });

  it('reports skipped/not_eligible for multi-turn requests and tenant_disabled when off', async () => {
    const multi = {
      ...request,
      body: {
        ...request.body,
        messages: [
          { role: 'user', content: 'a' },
          { role: 'assistant', content: 'b' },
          { role: 'user', content: 'c' },
        ],
      },
    };
    const s = stage({ nearest: vi.fn() }).stage;
    expect((await s.begin(multi)).semantic).toEqual({ result: 'skipped', reason: 'not_eligible' });
    expect((await s.begin({ ...request, tenantSemantic: false })).semantic).toEqual({
      result: 'skipped',
      reason: 'tenant_disabled',
    });
  });

  it('reports skipped/unavailable without an embedder, and bypass reasons', async () => {
    const noEmbedder = createCacheStage({
      exact: { get: vi.fn(() => Promise.resolve(null)), set: vi.fn() } as unknown as ExactCache,
      redisHealthy: () => true,
      maxTemperature: 0.2,
      threshold: 0.95,
      embedTimeoutMs: 80,
      verifierTimeoutMs: 80,
      lookupTimeoutMs: 50,
      log: { warn: vi.fn() },
    });
    expect((await noEmbedder.begin(request)).semantic).toEqual({
      result: 'skipped',
      reason: 'unavailable',
    });
    const s = stage({ nearest: vi.fn() }).stage;
    expect((await s.begin({ ...request, noStore: true })).semantic).toEqual({
      result: 'bypass',
      reason: 'no_store',
    });
    expect(
      (await s.begin({ ...request, body: { ...request.body, temperature: 1 } })).semantic,
    ).toEqual({ result: 'bypass', reason: 'not_eligible' });
  });
});
