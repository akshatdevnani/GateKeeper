import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMockServer } from './server.ts';
import type { MockOptions, MockStats } from './server.ts';

const baseOpts: MockOptions = {
  models: ['mock-small', 'mock-large'],
  latencyMs: 0,
  chunkDelayMs: 0,
};
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function start(
  overrides: Partial<MockOptions> = {},
): Promise<{ url: string; stats: MockStats }> {
  const { server, stats } = createMockServer({ ...baseOpts, ...overrides });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stats };
}

function chat(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

const msg = { model: 'mock-small', messages: [{ role: 'user', content: 'hi there' }] };

/** Reads a stream to the end, tolerating an abrupt termination. */
async function readAll(res: Response): Promise<{ text: string; errored: boolean }> {
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const r = (await reader?.read()) as { done: boolean; value?: Uint8Array } | undefined;
      if (!r || r.done) return { text, errored: false };
      text += decoder.decode(r.value, { stream: true });
    }
  } catch {
    return { text, errored: true };
  }
}

const frames = (text: string): string[] =>
  text
    .split('\n\n')
    .filter((f) => f.length > 0)
    .map((f) => f.replace(/^data: /, ''));

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

describe('POST /v1/chat/completions (non-stream)', () => {
  it('returns an OpenAI-shaped completion with usage', async () => {
    const { url, stats } = await start();
    const res = await chat(url, msg);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      object: 'chat.completion',
      model: 'mock-small',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Mock reply to: hi there' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 5, total_tokens: 7 },
    });
    await waitFor(() => stats.completed === 1);
    expect(stats).toMatchObject({ requests: 1, completed: 1, aborted: 0, errors: 0 });
  });

  it('omits usage with x-mock-omit-usage', async () => {
    const { url } = await start();
    const body = (await (await chat(url, msg, { 'x-mock-omit-usage': '1' })).json()) as object;
    expect('usage' in body).toBe(false);
  });

  it('honours x-mock-latency-ms', async () => {
    const { url } = await start();
    const t0 = performance.now();
    await chat(url, msg, { 'x-mock-latency-ms': '100' });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(90);
  });

  it('returns a forced error with retry-after and OpenAI error shape', async () => {
    const { url, stats } = await start();
    const res = await chat(url, msg, { 'x-mock-status': '503', 'x-mock-retry-after': '7' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('7');
    expect(await res.json()).toEqual({
      error: {
        message: expect.any(String) as string,
        type: 'api_error',
        param: null,
        code: 'service_unavailable',
      },
    });
    await waitFor(() => stats.errors === 1);
    expect(stats.errors).toBe(1);
  });

  it('applies an instance-wide MOCK_STATUS, overridable per request', async () => {
    const { url } = await start({ status: 500 });
    expect((await chat(url, msg)).status).toBe(500);
    expect((await chat(url, msg, { 'x-mock-status': '429' })).status).toBe(429);
  });

  it('rejects a bad x-mock header with 400 naming it', async () => {
    const { url } = await start();
    const res = await chat(url, msg, { 'x-mock-chunks': '0' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('x-mock-chunks');
  });

  it('truncates at max_tokens with finish_reason length', async () => {
    const { url } = await start();
    const body = (await (await chat(url, { ...msg, max_tokens: 2 })).json()) as {
      choices: { finish_reason: string }[];
      usage: { completion_tokens: number };
    };
    expect(body.choices[0]?.finish_reason).toBe('length');
    expect(body.usage.completion_tokens).toBe(2);
  });

  it('returns 404 model_not_found for an unknown model', async () => {
    const { url } = await start();
    const res = await chat(url, { ...msg, model: 'gpt-nope' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { type: 'invalid_request_error', code: 'model_not_found' },
    });
  });

  it('returns 400 invalid_body for invalid JSON, bad schema and n=2', async () => {
    const { url } = await start();
    for (const body of ['{nope', { model: 'mock-small', messages: [] }, { ...msg, n: 2 }]) {
      const res = await chat(url, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { type: 'invalid_request_error', code: 'invalid_body' },
      });
    }
  });

  it('returns 413 for bodies over 1 MiB', async () => {
    const { url } = await start();
    const res = await chat(url, { ...msg, pad: 'x'.repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
  });

  it('counts an oversized body as an error, not completed', async () => {
    const { url, stats } = await start();
    const res = await chat(url, { ...msg, pad: 'x'.repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
    await waitFor(() => stats.errors === 1);
    expect(stats).toMatchObject({ errors: 1, completed: 0, aborted: 0 });
  });

  it('rejects x-mock-chunks above the maximum', async () => {
    const { url } = await start();
    const res = await chat(url, msg, { 'x-mock-chunks': '10001' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_header' } });
  });

  it('rejects malformed UTF-8 bodies with 400 invalid_body', async () => {
    const { url } = await start();
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.concat([
        Buffer.from('{"model":"mock-small","x":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_body' } });
  });

  it('accepts assistant tool_calls history without content, and tool messages', async () => {
    const { url } = await start();
    const res = await chat(url, {
      model: 'mock-small',
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: '20C' },
      ],
    });
    expect(res.status).toBe(200);
  });

  it('requires the bearer token when MOCK_API_KEY is set', async () => {
    const { url } = await start({ apiKey: 'secret' });
    const denied = await chat(url, msg);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: { code: 'invalid_api_key' } });
    expect((await chat(url, msg, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await chat(url, msg, { authorization: 'Bearer secret' })).status).toBe(200);
  });
});

describe('POST /v1/chat/completions (stream)', () => {
  const streamMsg = { ...msg, stream: true };

  it('streams chunks ending with [DONE], without usage by default', async () => {
    const { url } = await start();
    const res = await chat(url, streamMsg, { 'x-mock-chunks': '3' });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const { text, errored } = await readAll(res);
    expect(errored).toBe(false);
    const f = frames(text);
    expect(f.at(-1)).toBe('[DONE]');
    const parsed = f.slice(0, -1).map((x) => JSON.parse(x) as Record<string, unknown>);
    expect(parsed).toHaveLength(1 + 3 + 1);
    expect(parsed.some((c) => 'usage' in c)).toBe(false);
  });

  it('sends the usage chunk only when include_usage is requested', async () => {
    const { url } = await start();
    const withUsage = frames(
      (await readAll(await chat(url, { ...streamMsg, stream_options: { include_usage: true } })))
        .text,
    );
    const last = JSON.parse(withUsage.at(-2) ?? '') as { choices: unknown[]; usage: unknown };
    expect(last.choices).toEqual([]);
    expect(last.usage).toMatchObject({ prompt_tokens: 2, completion_tokens: 5, total_tokens: 7 });

    const omitted = frames(
      (
        await readAll(
          await chat(
            url,
            { ...streamMsg, stream_options: { include_usage: true } },
            { 'x-mock-omit-usage': 'true' },
          ),
        )
      ).text,
    );
    expect(omitted.some((x) => x.includes('"usage"'))).toBe(false);
  });

  it('spaces chunks by x-mock-chunk-delay-ms', async () => {
    const { url } = await start();
    const t0 = performance.now();
    await readAll(
      await chat(url, streamMsg, { 'x-mock-chunks': '3', 'x-mock-chunk-delay-ms': '50' }),
    );
    // 5 chunks => 4 gaps of 50 ms
    expect(performance.now() - t0).toBeGreaterThanOrEqual(180);
  });

  it('counts a client abort on a hung request as aborted', async () => {
    const { url, stats } = await start();
    const ac = new AbortController();
    const pending = chat(url, msg, { 'x-mock-hang': '1' }, ac.signal).catch((e: unknown) => e);
    await waitFor(() => stats.requests === 1);
    ac.abort();
    await pending;
    await waitFor(() => stats.aborted === 1);
    expect(stats).toMatchObject({ requests: 1, aborted: 1, completed: 0 });
  });

  it('x-mock-fail-after-chunks kills the stream without [DONE] and is not an abort', async () => {
    const { url, stats } = await start();
    const res = await chat(url, streamMsg, { 'x-mock-fail-after-chunks': '2' });
    const { text, errored } = await readAll(res);
    const f = frames(text);
    expect(f).not.toContain('[DONE]');
    const complete = f.filter((x) => x.endsWith('}'));
    expect(complete).toHaveLength(3);
    expect(complete[0]).toContain('"role":"assistant"');
    expect(errored || !text.endsWith('[DONE]\n\n')).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(stats.aborted).toBe(0);
  });

  it('fail-after beyond the reply length still emits no finish_reason or usage', async () => {
    const { url } = await start();
    const res = await chat(
      url,
      { ...streamMsg, max_completion_tokens: 1, stream_options: { include_usage: true } },
      { 'x-mock-fail-after-chunks': '3' },
    );
    const { text } = await readAll(res);
    expect(text).not.toContain('"finish_reason":"length"');
    expect(text).not.toContain('"finish_reason":"stop"');
    expect(text).not.toContain('"completion_tokens"');
    expect(text).not.toContain('[DONE]');
    expect(frames(text)).toHaveLength(2);
  });

  it('fail-after counts content chunks, not the role frame', async () => {
    const { url } = await start();
    const { text } = await readAll(
      await chat(url, streamMsg, { 'x-mock-chunks': '5', 'x-mock-fail-after-chunks': '1' }),
    );
    expect(frames(text)).toHaveLength(2);
  });

  it('non-stream fail-after-chunks drops the connection with no response', async () => {
    const { url, stats } = await start();
    await expect(chat(url, msg, { 'x-mock-fail-after-chunks': '0' })).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 50));
    expect(stats.aborted).toBe(0);
  });
});

describe('embeddings', () => {
  const embed = (
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> =>
    fetch(`${url}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  interface EmbeddingsJson {
    data: { embedding: number[] }[];
    usage: { prompt_tokens: number };
  }

  it('returns deterministic unit vectors of the requested size with usage', async () => {
    const { url } = await start();
    const a = (await (
      await embed(url, { model: 'mock-embed', input: 'hello' })
    ).json()) as EmbeddingsJson;
    const b = (await (
      await embed(url, { model: 'mock-embed', input: ['hello', 'x'], dimensions: 8 })
    ).json()) as EmbeddingsJson;
    expect(a.data[0]?.embedding).toHaveLength(768);
    expect(a.usage.prompt_tokens).toBeGreaterThan(0);
    expect(Math.hypot(...(a.data[0]?.embedding ?? []))).toBeCloseTo(1, 5);
    expect(b.data).toHaveLength(2);
    expect(b.data[0]?.embedding).toHaveLength(8);
    const again = (await (
      await embed(url, { model: 'mock-embed', input: 'hello' })
    ).json()) as EmbeddingsJson;
    expect(again.data[0]?.embedding).toEqual(a.data[0]?.embedding);
  });

  it('gives reworded text a high cosine and unrelated text a low one', async () => {
    const { url } = await start();
    const vec = async (input: string): Promise<number[]> =>
      ((await (await embed(url, { model: 'mock-embed', input })).json()) as EmbeddingsJson).data[0]
        ?.embedding ?? [];
    const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
    const base = await vec('What is the capital of France?');
    expect(dot(base, await vec('what is the capital city of france'))).toBeGreaterThan(0.85);
    expect(dot(base, await vec('Explain how photosynthesis works in plants'))).toBeLessThan(0.3);
  });

  it('treats a flat token array as one input and only batches string[] / number[][]', async () => {
    const { url } = await start();
    const count = async (input: unknown): Promise<number> =>
      ((await (await embed(url, { model: 'mock-embed', input })).json()) as EmbeddingsJson).data
        .length;
    expect(await count([1, 2, 3])).toBe(1);
    expect(await count([[1, 2], [3]])).toBe(2);
    expect(await count(['a', 'b', 'c'])).toBe(3);
  });

  it('404s an unknown model, 400s a bad body, and honours the fault knobs', async () => {
    const { url } = await start();
    expect((await embed(url, { model: 'nope', input: 'x' })).status).toBe(404);
    expect((await embed(url, { model: 'mock-embed' })).status).toBe(400);
    const down = await embed(url, { model: 'mock-embed', input: 'x' }, { 'x-mock-status': '503' });
    expect(down.status).toBe(503);
  });
});

describe('other routes', () => {
  it('lists models', async () => {
    const { url } = await start();
    expect(await (await fetch(`${url}/v1/models`)).json()).toEqual({
      object: 'list',
      data: [
        { id: 'mock-small', object: 'model', created: 1700000000, owned_by: 'mock-provider' },
        { id: 'mock-large', object: 'model', created: 1700000000, owned_by: 'mock-provider' },
      ],
    });
  });

  it('returns 404 for unknown paths and 405 for wrong methods', async () => {
    const { url } = await start();
    const nf = await fetch(`${url}/nope`);
    expect(nf.status).toBe(404);
    expect(await nf.json()).toMatchObject({
      error: { type: 'invalid_request_error', param: null },
    });
    const na = await fetch(`${url}/v1/chat/completions`);
    expect(na.status).toBe(405);
    expect(na.headers.get('allow')).toBe('POST');
    expect((await fetch(`${url}/v1/models`, { method: 'POST' })).status).toBe(405);
  });

  it('ignores in-flight requests that finish after a stats reset', async () => {
    const { url, stats } = await start();
    const pending = chat(url, msg, { 'x-mock-latency-ms': '150' }).then((r) => r.text());
    await waitFor(() => stats.requests === 1);
    await fetch(`${url}/_mock/stats/reset`, { method: 'POST' });
    await pending;
    await new Promise((r) => setTimeout(r, 50));
    expect(stats).toEqual({ requests: 0, completed: 0, aborted: 0, errors: 0 });
  });

  it('reports and resets stats', async () => {
    const { url } = await start();
    await (await chat(url, msg)).text();
    const stats = (await (await fetch(`${url}/_mock/stats`)).json()) as { requests: number };
    expect(stats.requests).toBe(1);
    const reset = await fetch(`${url}/_mock/stats/reset`, { method: 'POST' });
    expect(reset.status).toBe(204);
    expect(await (await fetch(`${url}/_mock/stats`)).json()).toEqual({
      requests: 0,
      completed: 0,
      aborted: 0,
      errors: 0,
    });
  });
});
