import { describe, expect, it } from 'vitest';
import { buildStrip, parseTrace, stageDetail } from './trace.ts';

// Real stage order: auth, route, limits, guardrails, cache, provider, output.
const HEADER = JSON.stringify([
  { s: 'auth', ms: 0.4, d: { tenant: 'demo', plan: 'demo', key: 'gk_demo1' } },
  { s: 'route', ms: 0.1, d: { requested: 'gk/auto', candidates: ['groq/x'] } },
  { s: 'limits', ms: 1.2, d: { allowed: true, remaining: 19, reserved_micros: 340 } },
  {
    s: 'guardrails',
    ms: 0.3,
    d: { pii: { EMAIL: 1 }, blocked: false, masked_preview: 'Hi <EMAIL_1>' },
  },
  { s: 'cache', ms: 42, d: { exact: 'miss', semantic: 'hit', similarity: 0.943 } },
]);

describe('parseTrace', () => {
  it('parses the compact header and tolerates junk', () => {
    expect(parseTrace(HEADER)).toHaveLength(5);
    expect(parseTrace('not json')).toBeNull();
    expect(parseTrace(null)).toBeNull();
    expect(parseTrace('{"s":"auth"}')).toBeNull();
    expect(parseTrace('[1,{"ms":2},{"s":"auth"}]')).toEqual([{ s: 'auth', ms: 0, d: {} }]);
  });

  it('exposes typed stage detail', () => {
    expect(stageDetail(parseTrace(HEADER), 'guardrails').masked_preview).toBe('Hi <EMAIL_1>');
    expect(stageDetail(parseTrace(HEADER), 'auth').key).toBe('gk_demo1');
    expect(stageDetail(null, 'cache')).toEqual({});
  });
});

describe('buildStrip', () => {
  it('marks reached stages done and unreached ones skipped (semantic cache hit)', () => {
    const steps = buildStrip(parseTrace(HEADER), 200);
    expect(steps.map((s) => s.name)).toEqual([
      'auth',
      'route',
      'limits',
      'guardrails',
      'cache',
      'provider',
      'output',
    ]);
    expect(steps.map((s) => s.state)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
      'skipped',
      'skipped',
    ]);
    expect(steps[2]?.summary).toBe('19 left');
    expect(steps[3]?.summary).toBe('1 PII masked');
    expect(steps[4]?.summary).toBe('semantic 0.943');
  });

  it('explains a semantic miss: nearest similarity below the threshold, or another reason', () => {
    const cache = (d: Record<string, unknown>) =>
      buildStrip(parseTrace(JSON.stringify([{ s: 'cache', ms: 5, d }])), 200)[4]?.summary;
    expect(
      cache({
        exact: 'miss',
        semantic: 'miss',
        reason: 'below_threshold',
        similarity: 0.7771,
        threshold: 0.95,
      }),
    ).toBe('miss · nearest 0.78 < 0.95');
    expect(cache({ exact: 'miss', semantic: 'miss', reason: 'embed_failed' })).toBe(
      'miss · embed failed',
    );
    expect(
      cache({
        exact: 'miss',
        semantic: 'miss',
        reason: 'verifier_rejected',
        similarity: 0.9975,
        verifier: 'different',
      }),
    ).toBe('miss · judge: different (similar 0.998)');
    expect(cache({ exact: 'miss', semantic: 'miss', reason: 'verifier_failed' })).toBe(
      'miss · judge failed',
    );
    expect(cache({ exact: 'miss', semantic: 'hit', similarity: 0.9927, verifier: 'same' })).toBe(
      'semantic 0.993 · judge same',
    );
    expect(cache({ exact: 'bypass', semantic: 'bypass', reason: 'no_store' })).toBe(
      'bypass · no store',
    );
    expect(cache({ exact: 'miss', semantic: 'miss' })).toBe('miss');
  });

  it('shows a stream (no output stage) as provider done, output skipped', () => {
    const trace = parseTrace(
      '[{"s":"auth","ms":1,"d":{}},{"s":"provider","ms":9,"d":{"attempts":[{"model":"m","outcome":"ok","ms":9}],"fallback":false}}]',
    );
    const steps = buildStrip(trace, 200);
    expect(steps[5]?.state).toBe('done');
    expect(steps[6]?.state).toBe('skipped');
  });

  it('marks limits blocked when denied, with the retry hint', () => {
    const trace = parseTrace(
      '[{"s":"auth","ms":1,"d":{}},{"s":"route","ms":1,"d":{}},{"s":"limits","ms":1,"d":{"allowed":false,"code":"rate_limit_exceeded","retry_after_s":3}}]',
    );
    const steps = buildStrip(trace, 429);
    expect(steps[1]?.state).toBe('done');
    expect(steps[2]?.state).toBe('blocked');
    expect(steps[2]?.summary).toBe('denied · retry 3s');
    expect(steps[3]?.state).toBe('skipped');
  });

  it('marks guardrails blocked when the policy blocks', () => {
    const trace = parseTrace(
      '[{"s":"auth","ms":1,"d":{}},{"s":"guardrails","ms":1,"d":{"blocked":true}}]',
    );
    expect(buildStrip(trace, 400)[3]?.state).toBe('blocked');
  });

  it('shows dropped stages as truncated, not skipped', () => {
    const trace = parseTrace(
      '[{"s":"auth","ms":1,"d":{}},{"s":"truncated","ms":0,"d":{"dropped":5}}]',
    );
    const steps = buildStrip(trace, 200);
    expect(steps[0]?.state).toBe('done');
    expect(steps[1]?.state).toBe('truncated');
    expect(steps[6]?.state).toBe('truncated');
  });
});
