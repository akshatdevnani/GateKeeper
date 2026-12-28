import { describe, expect, it } from 'vitest';
import { computeCostMicros } from './cost.ts';

const small = {
  inputMicrosPerMtok: 1_000_000n,
  outputMicrosPerMtok: 2_000_000n,
  cachedInputMicrosPerMtok: 500_000n,
};
const groq = {
  inputMicrosPerMtok: 75_000n,
  outputMicrosPerMtok: 300_000n,
  cachedInputMicrosPerMtok: 75_000n,
};

describe('computeCostMicros', () => {
  it('is 0 for zero, null and missing tokens', () => {
    expect(computeCostMicros(small, { inputTokens: 0, outputTokens: 0 })).toBe(0n);
    expect(computeCostMicros(small, { inputTokens: null, outputTokens: null })).toBe(0n);
    expect(computeCostMicros(small, {})).toBe(0n);
  });

  it('prices cached tokens separately from the uncached remainder', () => {
    // 600k uncached at $1 + 400k cached at $0.50 + 1M output at $2 = $2.8
    const cost = computeCostMicros(small, {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 1_000_000,
    });
    expect(cost).toBe(600_000n + 200_000n + 2_000_000n);
  });

  it('clamps uncached input to 0 when cached exceeds input', () => {
    expect(computeCostMicros(small, { inputTokens: 10, cachedInputTokens: 2_000_000 })).toBe(
      1_000_000n,
    );
  });

  it('rounds up so a tiny request still costs one micro-dollar', () => {
    expect(computeCostMicros(groq, { inputTokens: 1 })).toBe(1n);
    expect(computeCostMicros(groq, { inputTokens: 13_333, outputTokens: 0 })).toBe(1000n);
    expect(computeCostMicros(groq, { inputTokens: 13_334 })).toBe(1001n);
  });

  it('stays exact beyond Number.MAX_SAFE_INTEGER instead of throwing', () => {
    const big = { ...small, inputMicrosPerMtok: 5_000_000n };
    expect(computeCostMicros(big, { inputTokens: 2_000_000_000 })).toBe(10_000_000_000n);
    const rich = { ...small, inputMicrosPerMtok: 9_000_000_000_000_000n };
    expect(computeCostMicros(rich, { inputTokens: 1_100_000 })).toBe(9_900_000_000_000_000n);
  });
});
