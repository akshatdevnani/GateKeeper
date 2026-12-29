import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExactCache, SemanticCache } from '@gatekeeper/semcache';
import { createCacheStage } from './stage.ts';
import type { CacheRequest } from './stage.ts';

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

const embed = vi.fn(() => Promise.resolve([0.5]));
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

beforeEach(() => {
  embed.mockClear();
});

function stage(semantic: Partial<SemanticCache>, redisHealthy = true, lookupTimeoutMs = 50) {
  const warn = vi.fn();
  const get = vi.fn<(tenant: string, key: string) => Promise<null>>(() => Promise.resolve(null));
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
      lookupTimeoutMs,
      log: { warn },
    }),
  };
}

describe('cache stage', () => {
  it('treats a failing semantic lookup as a miss and logs it', async () => {
    const lookup = vi.fn(() => Promise.reject(new Error('db down')));
    const { stage: s, warn } = stage({ lookup });
    const ctx = await s.begin(request);
    expect(ctx.status).toBe('miss');
    expect(ctx.hit).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('gives up on a stalled semantic lookup after the deadline', async () => {
    const lookup = vi.fn(() => new Promise<never>(() => undefined));
    const { stage: s, warn } = stage({ lookup });
    const started = Date.now();
    const ctx = await s.begin(request);
    expect(ctx.status).toBe('miss');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('uses only the semantic cache while Redis is unhealthy', async () => {
    const lookup = vi.fn(() => Promise.resolve(null));
    const { stage: s, get } = stage({ lookup }, false);
    expect((await s.begin(request)).status).toBe('miss');
    expect(get).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('skips the semantic cache for PII prompts even when masking is off', async () => {
    const lookup = vi.fn();
    const { stage: s } = stage({ lookup });
    const ctx = await s.begin({ ...request, piiDetected: true, masking: false });
    expect(lookup).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(ctx.status).toBe('miss');
  });

  it('keys the exact cache by masking policy', async () => {
    const { stage: s, get } = stage({ lookup: vi.fn(() => Promise.resolve(null)) });
    await s.begin(request);
    await s.begin({ ...request, masking: false });
    const [first, second] = get.mock.calls.map((c) => c[1]);
    expect(first).toBeDefined();
    expect(first).not.toBe(second);
  });

  it('close() waits for in-flight stores and refuses new ones', async () => {
    let release: () => void = () => undefined;
    const { stage: s, set } = stage({ lookup: vi.fn(() => Promise.resolve(null)) });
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
    const { stage: s, set } = stage({ lookup: vi.fn(() => Promise.resolve(null)) });
    set.mockImplementation(() => new Promise<void>(() => undefined));
    const ctx = await s.begin(request);
    ctx.store('mock/mock-small', entry);
    const started = Date.now();
    await s.close(50);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
