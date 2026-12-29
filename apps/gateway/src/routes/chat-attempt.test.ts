/**
 * Unit tests for the stream commit point in `attemptChat`: what may be held back before the
 * first client-visible event, what commits, and when a stream counts as a pre-commit failure.
 */
import { UpstreamError } from '@gatekeeper/providers';
import type { UpstreamResponse } from '@gatekeeper/providers';
import { describe, expect, it } from 'vitest';
import type { ResolvedModel } from '../catalogue.ts';
import { attemptChat, MAX_PENDING_CHARS } from './chat-attempt.ts';

const data = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
const role = data({ choices: [{ index: 0, delta: { role: 'assistant' } }] });
const text = (content: string): string => data({ choices: [{ index: 0, delta: { content } }] });
const usage = (n: number): string =>
  data({ choices: [], usage: { prompt_tokens: n, completion_tokens: 1 } });

function modelFor(chunks: string[], failAfter = false): ResolvedModel {
  const encoder = new TextEncoder();
  const response = (): UpstreamResponse => {
    const queue = [...chunks];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift();
        if (next !== undefined) controller.enqueue(encoder.encode(next));
        else if (failAfter) controller.error(new Error('socket reset'));
        else controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body,
      signal: new AbortController().signal,
      dispose: () => undefined,
      toError: (err: unknown) => new UpstreamError('network', String(err)),
    };
  };
  return {
    client: { chat: () => Promise.resolve(response()) },
    provider: { supportsIncludeUsage: true },
    upstreamModel: 'm',
  } as unknown as ResolvedModel;
}

const options = (clientWantsUsage = false) => ({
  stream: true,
  clientWantsUsage,
  idleTimeoutMs: 1000,
  headers: undefined,
});

describe('attemptChat stream commit point', () => {
  it('does not commit on a role-only chunk, and replays it in order on commit', async () => {
    const r = await attemptChat(modelFor([role, text('Hi')]), {}, options(), undefined);
    expect(r.ok).toBe(true);
    if (!r.ok || r.value.kind !== 'stream') throw new Error('expected a stream');
    expect(r.value.open.pending).toHaveLength(2);
    expect(r.value.open.pending[0]?.raw).toContain('"role":"assistant"');
    expect(r.value.open.pending[1]?.raw).toContain('Hi');
    r.release();
  });

  it('commits on a finish_reason chunk without content', async () => {
    const finish = data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    const r = await attemptChat(modelFor([role, finish]), {}, options(), undefined);
    expect(r.ok).toBe(true);
    if (r.ok) r.release();
  });

  it('a stream that ends or fails after only role chunks is a pre-commit failure', async () => {
    const ended = await attemptChat(modelFor([role, role]), {}, options(), undefined);
    expect(ended.ok).toBe(false);
    const failed = await attemptChat(modelFor([role], true), {}, options(), undefined);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.kind).toBe('network');
  });

  it('keeps only the latest hidden usage chunk and drops comments', async () => {
    const r = await attemptChat(
      modelFor([': keep-alive\n\n', usage(1), ': hb\n\n', usage(2), text('x')]),
      {},
      options(false),
      undefined,
    );
    if (!r.ok || r.value.kind !== 'stream') throw new Error('expected a stream');
    const raws = r.value.open.pending.map((e) => e.raw);
    expect(raws).toHaveLength(2);
    expect(raws.some((raw) => raw.startsWith(':'))).toBe(false);
    expect(raws[0]).toContain('"prompt_tokens":2');
    r.release();
  });

  it('fails non-retryably (413 -> 502) when too much is buffered before any output', async () => {
    const big = role.repeat(Math.ceil(MAX_PENDING_CHARS / role.length) + 2);
    const r = await attemptChat(modelFor([big, text('late')]), {}, options(), undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatchObject({ kind: 'http', status: 413 });
    }
  });
});
