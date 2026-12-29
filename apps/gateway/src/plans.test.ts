import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.ts';
import { PLANS, resolveMaxTokens } from './plans.ts';

function errorOf(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected an ApiError');
}

describe('resolveMaxTokens', () => {
  it('applies the plan default as max_tokens when the request omits both fields', () => {
    const r = resolveMaxTokens('free', {});
    expect(r.maxTokens).toBe(PLANS.free.defaultMaxTokens);
    expect(r.set).toEqual({ max_tokens: PLANS.free.defaultMaxTokens });
    expect(r.drop).toContain('max_completion_tokens');
    expect(resolveMaxTokens('pro', { max_tokens: null }).maxTokens).toBe(
      PLANS.pro.defaultMaxTokens,
    );
  });

  it('keeps a value within the plan cap in whichever field the client used', () => {
    expect(resolveMaxTokens('free', { max_tokens: 100 })).toMatchObject({
      maxTokens: 100,
      set: { max_tokens: 100 },
      drop: ['max_completion_tokens'],
    });
    expect(resolveMaxTokens('free', { max_completion_tokens: 50 })).toMatchObject({
      maxTokens: 50,
      set: { max_completion_tokens: 50 },
      drop: ['max_tokens'],
    });
  });

  it('prefers max_completion_tokens when both are present', () => {
    expect(resolveMaxTokens('pro', { max_tokens: 10, max_completion_tokens: 20 }).maxTokens).toBe(
      20,
    );
  });

  it('rejects values above the plan cap, and non-positive or non-integer values, with 400', () => {
    const over = errorOf(() =>
      resolveMaxTokens('demo', { max_tokens: PLANS.demo.maxMaxTokens + 1 }),
    );
    expect(over).toMatchObject({ status: 400, code: 'invalid_request_body', param: 'max_tokens' });
    expect(resolveMaxTokens('demo', { max_tokens: PLANS.demo.maxMaxTokens }).maxTokens).toBe(
      PLANS.demo.maxMaxTokens,
    );
    for (const bad of [0, -5, 1.5, '10']) {
      expect(errorOf(() => resolveMaxTokens('pro', { max_tokens: bad })).status).toBe(400);
    }
  });

  it('gives larger plans larger caps', () => {
    expect(PLANS.internal.maxMaxTokens).toBeGreaterThan(PLANS.free.maxMaxTokens);
    expect(PLANS.free.tiers).toEqual(['small']);
    expect(PLANS.pro.tiers).toContain('large');
  });
});
