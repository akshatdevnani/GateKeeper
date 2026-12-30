import { describe, expect, it } from 'vitest';
import { MAX_TRACE_BYTES, createTrace, previewOf, serializeTrace } from './trace.ts';
import type { TraceStage } from './trace.ts';

const stage = (n: number): TraceStage => ({
  s: 'provider',
  ms: n,
  d: { attempts: [{ model: 'm'.repeat(200), outcome: 'ok', ms: n }], fallback: false },
});

describe('createTrace', () => {
  it('does no work and produces no header when off', () => {
    const trace = createTrace(false);
    let built = false;
    trace.add('output', trace.mark(), () => {
      built = true;
      return { restored: 0, leaks: 0, format: 'none' };
    });
    expect(built).toBe(false);
    expect(trace.enabled).toBe(false);
    expect(trace.header()).toBeUndefined();
  });

  it('records stages in order with rounded durations', () => {
    const trace = createTrace(true);
    expect(trace.header()).toBeUndefined();
    trace.add('auth', trace.mark(), () => ({ tenant: 't', plan: 'demo', key: 'gk_abc' }));
    trace.add('output', trace.mark(), () => ({ restored: 1, leaks: 0, format: 'ok' }));
    const parsed = JSON.parse(trace.header() ?? '[]') as { s: string; ms: number }[];
    expect(parsed.map((p) => p.s)).toEqual(['auth', 'output']);
    expect(parsed[0]?.ms).toBeGreaterThanOrEqual(0);
  });
});

describe('serializeTrace', () => {
  it('keeps the header ASCII-only so any prompt text is a legal header value', () => {
    const preview = 'héllo 🌍\nline';
    const text = serializeTrace([
      {
        s: 'guardrails',
        ms: 1,
        d: {
          pii: {},
          injection: { score: 0, rules: [] },
          blocked: false,
          masked_preview: preview,
        },
      },
    ]);
    expect(/^[\x20-\x7e]*$/.test(text)).toBe(true);
    const parsed = JSON.parse(text) as { d: { masked_preview: string } }[];
    expect(parsed[0]?.d.masked_preview).toBe(preview);
  });

  it('drops the tail and appends a truncated marker when over 4 KB', () => {
    const stages = Array.from({ length: 30 }, (_, i) => stage(i));
    const text = serializeTrace(stages);
    expect(text.length).toBeLessThanOrEqual(MAX_TRACE_BYTES);
    const parsed = JSON.parse(text) as TraceStage[];
    const last = parsed.at(-1);
    expect(last).toMatchObject({ s: 'truncated' });
    expect(last?.d).toEqual({ dropped: 30 - (parsed.length - 1) });
    expect(parsed[0]).toMatchObject({ s: 'provider', ms: 0 });
  });

  it('leaves a trace that fits untouched', () => {
    const stages = [stage(1), stage(2)];
    expect(JSON.parse(serializeTrace(stages))).toEqual(stages);
  });
});

describe('previewOf', () => {
  it('cuts at 300 characters without splitting a surrogate pair', () => {
    expect(previewOf('short')).toBe('short');
    const long = `${'a'.repeat(299)}🌍${'b'.repeat(50)}`;
    const cut = previewOf(long);
    expect(cut).toBe(`${'a'.repeat(299)}…`);
    expect(previewOf('a'.repeat(400))).toHaveLength(301);
  });
});
