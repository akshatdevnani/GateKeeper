import { describe, expect, it } from 'vitest';
import { AUTO_THRESHOLD, complexityOf, lastUserText } from './auto.ts';

const user = (content: unknown): unknown[] => [{ role: 'user', content }];

describe('complexityOf', () => {
  it('keeps short factual questions on the small tier', () => {
    expect(complexityOf(user('What is the capital of France?'))).toEqual({
      score: 0,
      tier: 'small',
      reasons: [],
    });
  });

  it('one weak signal stays below the threshold', () => {
    expect(complexityOf(user('Why is the sky blue?'))).toMatchObject({
      score: 0.35,
      tier: 'small',
    });
    expect(complexityOf(user('x'.repeat(1600)))).toMatchObject({
      score: 0.35,
      tier: 'small',
      reasons: ['long_prompt'],
    });
    expect(AUTO_THRESHOLD).toBe(0.5);
  });

  it('two distinct reasoning keywords reach the large tier', () => {
    const result = complexityOf(user('Compare these designs and explain the trade-offs.'));
    expect(result).toMatchObject({ score: 0.5, tier: 'large' });
    expect(result.reasons).toEqual(['reasoning_keywords']);
  });

  it('detects code fences and several code-like lines', () => {
    expect(complexityOf(user('Fix this:\n```js\nfoo()\n```')).reasons).toContain('code');
    const lines = 'const a = 1;\nconst b = 2;\nfunction f() {\n  return a;\n}';
    expect(complexityOf(user(lines)).reasons).toContain('code');
    expect(complexityOf(user('const a = 1;')).reasons).not.toContain('code');
    const combined = complexityOf(user('Debug this:\n```ts\nlet x;\n```'));
    expect(combined).toMatchObject({ score: 0.65, tier: 'large' });
  });

  it('adds multi-question, long-conversation and needs signals', () => {
    expect(complexityOf(user('Is it A? Or B?')).reasons).toEqual(['multi_question']);
    const many = Array.from({ length: 7 }, () => ({ role: 'user', content: 'hi' }));
    expect(complexityOf(many).reasons).toEqual(['long_conversation']);
    const needy = complexityOf(user('hi'), { tools: true, json: true });
    expect(needy).toMatchObject({ score: 0.3, reasons: ['needs_tools', 'needs_json'] });
  });

  it('reads the last user message, including text parts, and clamps at 1', () => {
    const messages = [
      { role: 'user', content: 'Prove it step by step' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ];
    expect(lastUserText(messages)).toBe('thanks\n');
    expect(complexityOf(messages).score).toBe(0);
    const everything = complexityOf(
      user(`Analyze, compare and debug why this fails?\n\`\`\`\n${'y'.repeat(1600)}\n\`\`\`\nWhy?`),
      { tools: true, json: true },
    );
    expect(everything.score).toBe(1);
  });
});
