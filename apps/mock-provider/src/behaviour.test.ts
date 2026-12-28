import { describe, expect, it } from 'vitest';
import { BehaviourError, parseBehaviour } from './behaviour.ts';

const defaults = { latencyMs: 5, chunkDelayMs: 7, status: undefined };

describe('parseBehaviour', () => {
  it('uses env defaults when no headers are present', () => {
    expect(parseBehaviour({}, { ...defaults, status: 503 })).toEqual({
      latencyMs: 5,
      chunkDelayMs: 7,
      chunks: undefined,
      status: 503,
      retryAfterSeconds: undefined,
      hang: false,
      failAfterChunks: undefined,
      omitUsage: false,
    });
  });

  it('lets headers override env defaults', () => {
    const b = parseBehaviour(
      {
        'x-mock-latency-ms': '100',
        'x-mock-chunk-delay-ms': '0',
        'x-mock-chunks': '3',
        'x-mock-status': '429',
        'x-mock-retry-after': '2',
        'x-mock-hang': 'true',
        'x-mock-fail-after-chunks': '0',
        'x-mock-omit-usage': '1',
      },
      { ...defaults, status: 503 },
    );
    expect(b).toEqual({
      latencyMs: 100,
      chunkDelayMs: 0,
      chunks: 3,
      status: 429,
      retryAfterSeconds: 2,
      hang: true,
      failAfterChunks: 0,
      omitUsage: true,
    });
  });

  it('accepts the maximum chunk count and delay', () => {
    const b = parseBehaviour(
      { 'x-mock-chunks': '10000', 'x-mock-latency-ms': '2147483647' },
      defaults,
    );
    expect(b).toMatchObject({ chunks: 10000, latencyMs: 2147483647 });
  });

  it.each([
    ['x-mock-latency-ms', '-1'],
    ['x-mock-latency-ms', 'abc'],
    ['x-mock-chunk-delay-ms', '1.5'],
    ['x-mock-chunks', '0'],
    ['x-mock-chunks', '10001'],
    ['x-mock-latency-ms', '2147483648'],
    ['x-mock-chunk-delay-ms', '2147483648'],
    ['x-mock-status', '418'],
    ['x-mock-status', 'x'],
    ['x-mock-retry-after', '-3'],
    ['x-mock-hang', 'maybe'],
    ['x-mock-fail-after-chunks', '-1'],
    ['x-mock-omit-usage', 'yes'],
  ])('rejects %s=%s naming the header', (name, value) => {
    const run = (): unknown => parseBehaviour({ [name]: value }, defaults);
    expect(run).toThrow(BehaviourError);
    expect(run).toThrow(name);
  });
});
