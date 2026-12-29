import { describe, expect, it } from 'vitest';
import {
  charsToTokens,
  deltaChars,
  estimateImageTokens,
  estimateInputTokens,
  requestChars,
} from './estimate.ts';

describe('image token estimate', () => {
  it('charges 1600 tokens per image_url part and nothing for text', () => {
    expect(
      estimateImageTokens([
        { role: 'user', content: 'plain' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'x' },
            { type: 'image_url', image_url: { url: 'a' } },
            { type: 'image_url', image_url: { url: 'b' } },
          ],
        },
      ]),
    ).toBe(3200);
    expect(estimateImageTokens('nope')).toBe(0);
  });
});

describe('token estimator', () => {
  it('rounds chars/4 up', () => {
    expect(charsToTokens(0)).toBe(0);
    expect(charsToTokens(1)).toBe(1);
    expect(charsToTokens(8)).toBe(2);
    expect(charsToTokens(9)).toBe(3);
  });

  it('counts string content and the text parts of array content', () => {
    expect(
      requestChars([
        { role: 'system', content: 'abcd' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'efgh' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'text', text: 'ij' },
          ],
        },
        { role: 'assistant', content: null },
      ]),
    ).toBe(10);
    expect(estimateInputTokens([{ role: 'user', content: 'x'.repeat(41) }])).toBe(11);
  });

  it('counts tool-call argument strings in the request', () => {
    expect(
      requestChars([
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }],
        },
      ]),
    ).toBe(7);
  });

  it('ignores malformed input instead of throwing', () => {
    expect(requestChars(undefined)).toBe(0);
    expect(requestChars([null, 3, { content: { x: 1 } }])).toBe(0);
  });

  it('counts content, reasoning, reasoning_content and tool arguments in a stream delta', () => {
    const chunk = {
      choices: [
        {
          delta: {
            content: 'abc',
            reasoning: 'de',
            reasoning_content: 'f',
            tool_calls: [{ index: 0, function: { arguments: '{"x"' } }],
          },
        },
      ],
    };
    expect(deltaChars(chunk)).toBe(10);
    expect(deltaChars({ choices: [{ delta: { role: 'assistant' } }] })).toBe(0);
    expect(deltaChars({ choices: [] })).toBe(0);
    expect(deltaChars({})).toBe(0);
  });
});
