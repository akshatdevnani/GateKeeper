import { describe, expect, it } from 'vitest';
import {
  cacheKey,
  contextHash,
  cosine,
  createStreamAccumulator,
  eligibility,
  entryFromCompletion,
  semanticInput,
  toChunks,
  toCompletion,
  toVectorLiteral,
} from './index.ts';
import type { EligibilityOptions } from './index.ts';

const base = {
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'What is 2+2?' },
  ],
  temperature: 0,
  max_tokens: 100,
};

describe('cacheKey', () => {
  const key = (body: Record<string, unknown>, tenantId = 't1', model = 'groq/x') =>
    cacheKey({ tenantId, model, body });

  it('ignores key order and excluded fields', () => {
    const a = key({ ...base, model: 'alias', stream: true, user: 'u', metadata: { a: 1 } });
    const b = key({ max_tokens: 100, temperature: 0, messages: [...base.messages] });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('separates tenants, models and any sampling or text difference', () => {
    const k = key(base);
    expect(key(base, 't2')).not.toBe(k);
    expect(key(base, 't1', 'groq/y')).not.toBe(k);
    expect(key({ ...base, max_tokens: 101 })).not.toBe(k);
    expect(key({ ...base, top_p: 0.5 })).not.toBe(k);
    expect(
      key({ ...base, messages: [base.messages[0], { role: 'user', content: 'what is 2+2?' }] }),
    ).not.toBe(k);
  });

  it('normalises a single text part to the string but keeps multi-part boundaries', () => {
    const parts = (...texts: string[]) => ({
      ...base,
      messages: [
        base.messages[0],
        { role: 'user', content: texts.map((text) => ({ type: 'text', text })) },
      ],
    });
    expect(key(parts('What is 2+2?'))).toBe(key(base));
    // Same concatenation, different part boundaries: PII masking sees different spans.
    const joined = 'Echo alice@example.com and bob@example.net';
    const split = key(parts('Echo alice@', 'example.com and bob@example.net'));
    expect(split).not.toBe(key(parts(joined)));
    expect(split).not.toBe(key(parts('Echo alice@example.com', ' and bob@example.net')));
    const image = {
      ...base,
      messages: [
        base.messages[0],
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] },
      ],
    };
    expect(key(image)).not.toBe(key(base));
  });
});

describe('contextHash / semanticInput', () => {
  it('ignores the user message but not system, sampling or response_format', () => {
    const other = { ...base, messages: [base.messages[0], { role: 'user', content: 'other' }] };
    expect(contextHash(other)).toBe(contextHash(base));
    expect(contextHash({ ...base, temperature: 0.1 })).not.toBe(contextHash(base));
    expect(contextHash({ ...base, response_format: { type: 'json_object' } })).not.toBe(
      contextHash(base),
    );
    expect(
      contextHash({
        ...base,
        messages: [{ role: 'system', content: 'Be long.' }, base.messages[1]],
      }),
    ).not.toBe(contextHash(base));
  });

  it('extracts the user text only for [system?] + one user message', () => {
    expect(semanticInput(base)).toBe('What is 2+2?');
    expect(semanticInput({ messages: [{ role: 'user', content: 'hi' }] })).toBe('hi');
    expect(
      semanticInput({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    ).toBe('hi');
  });

  it('is semantic-ineligible for multi-part text and for extra message fields', () => {
    const multi = {
      ...base,
      messages: [
        base.messages[0],
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is ' },
            { type: 'text', text: '2+2?' },
          ],
        },
      ],
    };
    expect(semanticInput(multi)).toBeNull();
    const named = (name: string) => ({
      ...base,
      messages: [base.messages[0], { role: 'user', name, content: 'What is 2+2?' }],
    });
    expect(semanticInput(named('alice'))).toBeNull();
    expect(
      eligibility(named('alice'), {
        tenantExact: true,
        tenantSemantic: true,
        noStore: false,
        piiDetected: false,
      }),
    ).toMatchObject({ exact: true, semantic: false });
    // The exact key still separates Alice from Bob.
    expect(cacheKey({ tenantId: 't', model: 'm', body: named('alice') })).not.toBe(
      cacheKey({ tenantId: 't', model: 'm', body: named('bob') }),
    );
    expect(semanticInput({ messages: [base.messages[1], base.messages[0]] })).toBeNull();
    expect(
      semanticInput({
        messages: [...base.messages, { role: 'assistant', content: 'a' }, base.messages[1]],
      }),
    ).toBeNull();
  });
});

describe('eligibility', () => {
  const opts: EligibilityOptions = {
    tenantExact: true,
    tenantSemantic: true,
    noStore: false,
    piiDetected: false,
  };
  const check = (body: Record<string, unknown>, o: Partial<EligibilityOptions> = {}) =>
    eligibility(body, { ...opts, ...o });

  it('allows both for a deterministic single-turn text request', () => {
    expect(check(base)).toEqual({ exact: true, semantic: true, reason: 'eligible' });
  });

  it.each([
    ['no-store header', base, { noStore: true }, 'no-store'],
    ['missing temperature', { messages: base.messages }, {}, 'temperature'],
    ['hot temperature', { ...base, temperature: 0.7 }, {}, 'temperature'],
    ['tools', { ...base, tools: [] }, {}, 'tools'],
    ['tool_choice', { ...base, tool_choice: 'auto' }, {}, 'tools'],
    ['functions', { ...base, functions: [{}] }, {}, 'tools'],
    ['logprobs', { ...base, logprobs: true }, {}, 'logprobs'],
    ['top_logprobs', { ...base, top_logprobs: 2 }, {}, 'logprobs'],
    ['n > 1', { ...base, n: 2 }, {}, 'n'],
  ])('bypasses both: %s', (_name, body, o, reason) => {
    expect(check(body, o)).toEqual({ exact: false, semantic: false, reason });
  });

  it('honours a custom maxTemperature', () => {
    expect(check({ ...base, temperature: 0.5 }, { maxTemperature: 0.5 }).exact).toBe(true);
  });

  it('applies tenant switches independently', () => {
    expect(check(base, { tenantExact: false })).toEqual({
      exact: false,
      semantic: true,
      reason: 'tenant-exact-off',
    });
    expect(check(base, { tenantSemantic: false })).toMatchObject({
      exact: true,
      semantic: false,
      reason: 'tenant-semantic-off',
    });
  });

  it('skips only the semantic cache for PII, multi-turn and non-text', () => {
    expect(check(base, { piiDetected: true })).toMatchObject({
      exact: true,
      semantic: false,
      reason: 'pii',
    });
    const multi = {
      ...base,
      messages: [...base.messages, { role: 'assistant', content: 'a' }, base.messages[1]],
    };
    expect(check(multi)).toMatchObject({ exact: true, semantic: false, reason: 'not-single-turn' });
    const image = {
      ...base,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }],
    };
    expect(check(image)).toMatchObject({ exact: true, semantic: false });
  });
});

const completion = (over: Record<string, unknown> = {}, message: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1',
  model: 'llama-3.1-8b',
  system_fingerprint: 'fp_1',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'Four.', ...message },
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  ...over,
});
const source = { provider: 'groq', publicModel: 'groq/llama' };

describe('entryFromCompletion', () => {
  it('builds an entry from a clean completion', () => {
    expect(entryFromCompletion(completion(), source)).toEqual({
      v: 1,
      model: 'llama-3.1-8b',
      content: 'Four.',
      finish_reason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 2 },
      system_fingerprint: 'fp_1',
      provider: 'groq',
      public_model: 'groq/llama',
    });
  });

  it.each([
    [
      'length finish',
      completion({ choices: [{ finish_reason: 'length', message: { content: 'x' } }] }),
    ],
    ['empty content', completion({}, { content: '' })],
    ['null content', completion({}, { content: null })],
    ['tool calls', completion({}, { tool_calls: [{ id: 'c' }] })],
    ['refusal', completion({}, { refusal: 'no' })],
    ['two choices', completion({ choices: [completion().choices[0], completion().choices[0]] })],
    ['no usage', completion({ usage: undefined })],
    ['garbage', 'nope'],
  ])('refuses: %s', (_name, input) => {
    expect(entryFromCompletion(input, source)).toBeNull();
  });
});

describe('stream accumulator', () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    model: 'llama-3.1-8b',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

  it('matches the entry built from the equivalent completion', () => {
    const acc = createStreamAccumulator();
    acc.push(chunk({ role: 'assistant', content: '' }));
    acc.push(chunk({ content: 'Fo' }));
    acc.push(chunk({ content: 'ur.' }));
    acc.push(chunk({}, 'stop'));
    acc.push({
      model: 'llama-3.1-8b',
      system_fingerprint: 'fp_1',
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    });
    expect(acc.toEntry(source)).toEqual(entryFromCompletion(completion(), source));
  });

  it('refuses a chunk with more than one choice but allows empty usage chunks', () => {
    const acc = createStreamAccumulator();
    acc.push({
      model: 'm',
      choices: [
        { index: 0, delta: { content: 'a' }, finish_reason: null },
        { index: 0, delta: { content: 'b' }, finish_reason: 'stop' },
      ],
    });
    acc.push({ model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    expect(acc.toEntry(source)).toBeNull();
  });

  it('refuses incomplete, tool-call and non-stop streams', () => {
    const noUsage = createStreamAccumulator();
    noUsage.push(chunk({ content: 'x' }, 'stop'));
    expect(noUsage.toEntry(source)).toBeNull();

    const usage = { model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    const tools = createStreamAccumulator();
    tools.push(chunk({ tool_calls: [{ index: 0 }] }));
    tools.push(chunk({ content: 'x' }, 'stop'));
    tools.push(usage);
    expect(tools.toEntry(source)).toBeNull();

    const length = createStreamAccumulator();
    length.push(chunk({ content: 'x' }, 'length'));
    length.push(usage);
    expect(length.toEntry(source)).toBeNull();
  });
});

describe('replay', () => {
  const entry = entryFromCompletion(completion(), source);
  if (!entry) throw new Error('fixture');

  it('toCompletion reports original usage', () => {
    expect(toCompletion(entry, { id: 'chatcmpl-x', created: 5 })).toMatchObject({
      id: 'chatcmpl-x',
      object: 'chat.completion',
      created: 5,
      model: 'llama-3.1-8b',
      system_fingerprint: 'fp_1',
      choices: [{ message: { role: 'assistant', content: 'Four.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  });

  it('toChunks emits role, content, finish and optional usage', () => {
    const plain = toChunks(entry, { id: 'i', created: 1, includeUsage: false });
    expect(plain).toHaveLength(3);
    expect(plain[0]?.choices[0]?.delta).toEqual({ role: 'assistant', content: '' });
    expect(plain[1]?.choices[0]?.delta).toEqual({ content: 'Four.' });
    expect(plain[2]?.choices[0]).toMatchObject({ delta: {}, finish_reason: 'stop' });
    const withUsage = toChunks(entry, { id: 'i', created: 1, includeUsage: true });
    expect(withUsage).toHaveLength(4);
    expect(withUsage[3]).toMatchObject({ choices: [], usage: { total_tokens: 12 } });
  });
});

describe('helpers', () => {
  it('cosine', () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosine([0, 0], [1, 1])).toBe(0);
    expect(() => cosine([1], [1, 2])).toThrow(RangeError);
  });

  it('toVectorLiteral enforces 768 finite dimensions', () => {
    const v = Array.from({ length: 768 }, () => 0.5);
    expect(toVectorLiteral(v)).toMatch(/^\[0\.5(,0\.5){767}\]$/);
    expect(() => toVectorLiteral(v.slice(1))).toThrow(RangeError);
    expect(() => toVectorLiteral([...v.slice(1), Number.NaN])).toThrow(RangeError);
  });
});
