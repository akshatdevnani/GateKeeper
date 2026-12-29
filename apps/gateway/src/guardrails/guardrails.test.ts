import { createSession, maskMessages } from '@gatekeeper/pii-scrub';
import type { PiiSession } from '@gatekeeper/pii-scrub';
import { describe, expect, it } from 'vitest';
import { applyInputGuardrails } from './input.ts';
import { entryStorable, hitUsable } from './cache-gate.ts';
import { createStreamRewriter, restoreCompletion, restoreText } from './output.ts';

const options = { piiMasking: true, injectionThreshold: 0.8, injectionAction: 'block' as const };
const entry = (content: string) => ({
  v: 1 as const,
  model: 'm',
  content,
  finish_reason: 'stop' as const,
  usage: { prompt_tokens: 1, completion_tokens: 1 },
  provider: 'mock',
  public_model: 'mock/mock-small',
});

function sessionWithEmail(): ReturnType<typeof createSession> {
  const session = createSession();
  maskMessages([{ role: 'user', content: 'mail bob@example.com please' }], session);
  return session;
}

describe('input guardrails', () => {
  const messages = [{ role: 'user', content: 'mail bob@example.com please' }];

  it('masks and reports PII when masking is on', () => {
    const r = applyInputGuardrails(messages, options);
    expect(r.piiDetected).toBe(true);
    expect(r.session.isEmpty).toBe(false);
    expect(JSON.stringify(r.messages)).toContain('<EMAIL_1>');
  });

  it('still reports PII when masking is off, without masking or restoring', () => {
    const r = applyInputGuardrails(messages, { ...options, piiMasking: false });
    expect(r.piiDetected).toBe(true);
    expect(r.session.isEmpty).toBe(true);
    expect(r.messages).toBe(messages);
  });
});

describe('cache gate', () => {
  it('refuses to store raw PII from the provider', () => {
    const session = sessionWithEmail();
    expect(entryStorable(entry('write to <EMAIL_1>'), session, undefined)).toBe(true);
    expect(entryStorable(entry('write to eve@example.org'), session, undefined)).toBe(false);
  });

  it('checks response_format on the restored content', () => {
    const format = {
      type: 'json_schema',
      json_schema: { name: 'x', schema: { type: 'object', required: ['a'] } },
    };
    const session = createSession();
    expect(entryStorable(entry('{"a":1}'), session, format)).toBe(true);
    expect(entryStorable(entry('{"b":1}'), session, format)).toBe(false);
    expect(hitUsable(entry('not json'), session, { type: 'json_object' })).toBe(false);
    expect(hitUsable(entry('{"a":1}'), session, { type: 'json_object' })).toBe(true);
  });
});

describe('restoreText / restoreCompletion', () => {
  it('keeps JSON valid when the raw value has quotes and newlines', () => {
    const quoted = {
      isEmpty: false,
      restore: (text: string) => text.replace('<EMAIL_1>', 'a"b\nc@example.com'),
    } as unknown as PiiSession;
    const text = '{"to":"<EMAIL_1>"}';
    const restored = restoreText(text, quoted, true);
    expect(JSON.parse(restored)).toEqual({ to: 'a"b\nc@example.com' });
    expect(() => {
      JSON.parse(quoted.restore(text));
    }).toThrow();
    const completion = restoreCompletion(
      { choices: [{ message: { content: text } }] },
      quoted,
      true,
    );
    expect(completion).toEqual({ choices: [{ message: { content: restored } }] });
  });

  it('falls back to text restore when the content is not JSON', () => {
    const session = sessionWithEmail();
    expect(restoreText('hi <EMAIL_1>', session, true)).toBe('hi bob@example.com');
  });
});

describe('stream rewriter ordering', () => {
  it('emits the delta text, then held text, then the finish marker', () => {
    const session = sessionWithEmail();
    const rewriter = createStreamRewriter(session);
    const chunk = {
      id: 'c',
      choices: [{ index: 0, delta: { content: 'hello <EMA' }, finish_reason: 'stop' }],
    };
    const out = rewriter.rewrite(chunk);
    const texts = out.map(
      (c) => (c['choices'] as { delta: { content?: string } }[])[0]?.delta.content ?? '',
    );
    expect(texts.join('')).toBe('hello <EMA');
    const finishAt = out.findIndex(
      (c) => (c['choices'] as { finish_reason: string | null }[])[0]?.finish_reason === 'stop',
    );
    expect(finishAt).toBe(out.length - 1);
    expect(texts.slice(0, finishAt).join('')).toBe('hello <EMA');
  });
});
