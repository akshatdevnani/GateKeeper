import { describe, expect, it } from 'vitest';
import { buildCompletion, buildReply, buildStreamChunks, computeUsage } from './completion.ts';
import type { CompletionParams } from './completion.ts';

const base: CompletionParams = {
  id: 'chatcmpl-mock-1',
  created: 1,
  model: 'mock-small',
  messages: [{ role: 'user', content: 'hello there world' }],
};

type Delta = { choices: { delta: { content?: string }; finish_reason: string | null }[] };
const joinDeltas = (chunks: Record<string, unknown>[]): string =>
  (chunks as Delta[]).map((c) => c.choices[0]?.delta.content ?? '').join('');

describe('buildReply', () => {
  it('echoes the first 12 words of the last user message', () => {
    const words = Array.from({ length: 20 }, (_, i) => `w${i}`).join(' ');
    const { words: out } = buildReply({
      ...base,
      messages: [
        { role: 'user', content: 'ignored' },
        { role: 'user', content: [{ type: 'text', text: words }] },
      ],
    });
    expect(out.join(' ')).toBe(`Mock reply to: ${words.split(' ').slice(0, 12).join(' ')}`);
  });

  it('uses (empty) when there is no user text', () => {
    expect(
      buildReply({ ...base, messages: [{ role: 'user', content: null }] }).words.join(' '),
    ).toBe('Mock reply to: (empty)');
  });

  it('cycles the fixed word list for x-mock-chunks', () => {
    const { words } = buildReply({ ...base, chunks: 10 });
    expect(words).toHaveLength(10);
    expect(words[0]).toBe('alpha');
    expect(words[7]).toBe('hotel');
    expect(words[8]).toBe('alpha');
  });

  it('truncates at max_tokens with finish_reason length', () => {
    const r = buildReply({ ...base, chunks: 5, maxTokens: 2 });
    expect(r).toEqual({ words: ['alpha', 'bravo'], finishReason: 'length' });
    expect(buildReply({ ...base, chunks: 2, maxTokens: 2 }).finishReason).toBe('stop');
  });
});

describe('buildReply limits and tool history', () => {
  it('applies max_tokens before allocating huge chunk counts', () => {
    const r = buildReply({ ...base, chunks: 2_000_000_000, maxTokens: 3 });
    expect(r.words).toHaveLength(3);
    expect(r.finishReason).toBe('length');
  });

  it('treats missing content (assistant tool_calls) as empty text', () => {
    const messages = [{ role: 'assistant' }, { role: 'user', content: 'abcd' }];
    expect(computeUsage(messages, 1).prompt_tokens).toBe(1);
    expect(buildReply({ ...base, messages }).words.join(' ')).toBe('Mock reply to: abcd');
  });
});

describe('computeUsage', () => {
  it('rounds prompt tokens up from chars/4 with a minimum of 1', () => {
    const msgs = [
      { role: 'system', content: 'abcde' },
      { role: 'user', content: [{ type: 'text', text: 'abc' }] },
    ];
    expect(computeUsage(msgs, 3)).toEqual({
      prompt_tokens: 2,
      completion_tokens: 3,
      total_tokens: 5,
    });
    expect(computeUsage([{ role: 'user', content: '' }], 0).prompt_tokens).toBe(1);
  });
});

describe('buildCompletion', () => {
  it('has the OpenAI shape and optional usage', () => {
    const body = buildCompletion(base) as { choices: { message: { content: string } }[] };
    expect(body).toMatchObject({
      id: 'chatcmpl-mock-1',
      object: 'chat.completion',
      system_fingerprint: 'mock',
      usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
    });
    expect(body.choices[0]?.message.content).toBe('Mock reply to: hello there world');
    expect('usage' in buildCompletion({ ...base, omitUsage: true })).toBe(false);
  });
});

describe('buildStreamChunks', () => {
  it('emits role, one chunk per word, then a finish chunk', () => {
    const chunks = [...buildStreamChunks({ ...base, chunks: 3 })] as Delta[];
    expect(chunks).toHaveLength(1 + 3 + 1);
    expect(chunks[0]?.choices[0]).toMatchObject({ delta: { role: 'assistant', content: '' } });
    expect(chunks.at(-1)?.choices[0]).toMatchObject({ delta: {}, finish_reason: 'stop' });
    expect(chunks.every((c) => !('usage' in c))).toBe(true);
  });

  it('adds usage:null everywhere plus a trailing usage chunk when requested', () => {
    const chunks = [...buildStreamChunks({ ...base, chunks: 2, includeUsage: true })];
    expect(chunks).toHaveLength(1 + 2 + 1 + 1);
    expect(chunks.slice(0, -1).every((c) => c['usage'] === null)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({
      choices: [],
      usage: { completion_tokens: 2, total_tokens: expect.any(Number) as number },
    });
  });

  it('omits finish and usage frames for a fault stream', () => {
    const chunks = [
      ...buildStreamChunks({ ...base, chunks: 2, includeUsage: true, omitTerminal: true }),
    ] as Delta[];
    expect(chunks).toHaveLength(1 + 2);
    expect(
      chunks.some((c) => c.choices[0]?.finish_reason !== null && c.choices[0] !== undefined),
    ).toBe(false);
  });

  it('never sends usage when omitUsage is set', () => {
    const chunks = [...buildStreamChunks({ ...base, includeUsage: true, omitUsage: true })];
    expect(chunks.some((c) => 'usage' in c)).toBe(false);
  });

  it('concatenated deltas equal the non-stream content', () => {
    for (const p of [base, { ...base, chunks: 9 }, { ...base, chunks: 9, maxTokens: 4 }]) {
      const full = (buildCompletion(p) as { choices: { message: { content: string } }[] })
        .choices[0]?.message.content;
      expect(joinDeltas([...buildStreamChunks(p)])).toBe(full);
    }
  });
});
