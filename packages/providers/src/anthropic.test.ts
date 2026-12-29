import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicClient, isRetryable, readBodyText, readWithIdleTimeout } from './index.ts';
import type { ChatResult, UpstreamResponse } from './index.ts';
import { toAnthropicRequest } from './anthropic-translate.ts';

const servers: http.Server[] = [];
let lastRequest:
  { headers: http.IncomingHttpHeaders; url: string; body: Record<string, unknown> } | undefined;

async function serve(respond: (res: http.ServerResponse) => void, status = 200): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      lastRequest = {
        headers: req.headers,
        url: req.url ?? '',
        body: JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>,
      };
      res.statusCode = status;
      respond(res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  lastRequest = undefined;
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

const sse = (events: Array<[string, unknown]>): string =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');

function client(baseUrl: string, extra: { streamIdleTimeoutMs?: number } = {}): AnthropicClient {
  return new AnthropicClient(
    {
      id: 'anthropic',
      baseUrl,
      apiKey: 'sk-ant-fixture',
      models: ['claude-x'],
      supportsIncludeUsage: false,
    },
    { nowSeconds: () => 1_700_000_000, ...extra },
  );
}

function expectOk(r: ChatResult): UpstreamResponse {
  if (!r.ok) throw r.error;
  return r;
}

interface Frame {
  done?: boolean;
  id?: string;
  created?: number;
  choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }>;
  usage?: unknown;
  error?: { message: string; type: string; code: string };
}

const DONE: Frame = { done: true, choices: [] };

function parseFrames(text: string): Frame[] {
  return text
    .split('\n\n')
    .filter((f) => f.startsWith('data: '))
    .map((f) => f.slice(6))
    .map((d) => {
      if (d === '[DONE]') return DONE;
      const parsed = JSON.parse(d) as Partial<Frame>;
      return { choices: [], ...parsed };
    });
}

interface Completion {
  choices: Array<{ message: { content: string | null }; finish_reason: string }>;
}

const hello = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] };

describe('toAnthropicRequest', () => {
  it('extracts system/developer messages and merges same-role turns', () => {
    const req = toAnthropicRequest(
      {
        model: 'm',
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'developer', content: [{ type: 'text', text: 'Use JSON.' }] },
          { role: 'user', content: 'a' },
          { role: 'user', content: 'b' },
        ],
      },
      false,
    );
    expect(req.system).toBe('Be brief.\n\nUse JSON.');
    expect(req.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    ]);
    expect(req.max_tokens).toBe(1024);
  });

  it('merges consecutive tool results into one user turn, tool_result first', () => {
    const req = toAnthropicRequest(
      {
        model: 'm',
        messages: [
          { role: 'user', content: 'weather in A and B?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'w', arguments: '{"city":"A"}' } },
              { id: 'c2', type: 'function', function: { name: 'w', arguments: '{"city":"B"}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
          { role: 'tool', tool_call_id: 'c2', content: 'rain' },
          { role: 'user', content: 'thanks' },
        ],
      },
      false,
    );
    expect(req.messages).toHaveLength(3);
    expect(req.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'c1', name: 'w', input: { city: 'A' } },
        { type: 'tool_use', id: 'c2', name: 'w', input: { city: 'B' } },
      ],
    });
    expect(req.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'c1', content: 'sunny' },
        { type: 'tool_result', tool_use_id: 'c2', content: 'rain' },
        { type: 'text', text: 'thanks' },
      ],
    });
  });

  it('maps tool_choice and parallel_tool_calls', () => {
    const tools = [{ type: 'function', function: { name: 'f', description: 'd' } }];
    const map = (extra: object) =>
      toAnthropicRequest({ model: 'm', messages: [], tools, ...extra }, false).tool_choice;
    expect(map({})).toBeUndefined();
    expect(map({ tool_choice: 'auto' })).toEqual({ type: 'auto' });
    expect(map({ tool_choice: 'none' })).toEqual({ type: 'none' });
    expect(map({ tool_choice: 'required' })).toEqual({ type: 'any' });
    expect(map({ tool_choice: { type: 'function', function: { name: 'f' } } })).toEqual({
      type: 'tool',
      name: 'f',
    });
    expect(map({ tool_choice: 'required', parallel_tool_calls: false })).toEqual({
      type: 'any',
      disable_parallel_tool_use: true,
    });
    expect(map({ parallel_tool_calls: false })).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
    const request = toAnthropicRequest({ model: 'm', messages: [], tools }, false);
    expect(request.tools).toEqual([
      { name: 'f', description: 'd', input_schema: { type: 'object' } },
    ]);
    // No tools: tool_choice would be rejected upstream, so it is dropped.
    expect(
      toAnthropicRequest({ model: 'm', messages: [], tool_choice: 'required' }, false).tool_choice,
    ).toBeUndefined();
  });

  it('maps sampling params and drops unsupported ones', () => {
    const req = toAnthropicRequest(
      {
        model: 'm',
        messages: [],
        max_tokens: 10,
        max_completion_tokens: 20,
        temperature: 1.7,
        top_p: 0.9,
        stop: 'END',
        user: 'u1',
        seed: 1,
        logprobs: true,
        presence_penalty: 1,
        frequency_penalty: 1,
        response_format: { type: 'json_object' },
        stream_options: { include_usage: true },
      },
      true,
    );
    expect(req).toEqual({
      model: 'm',
      max_tokens: 20,
      messages: [],
      stream: true,
      stop_sequences: ['END'],
      temperature: 1,
      top_p: 0.9,
      metadata: { user_id: 'u1' },
    });
  });

  it('converts image parts', () => {
    const req = toAnthropicRequest(
      {
        model: 'm',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              { type: 'image_url', image_url: { url: 'https://x.test/a.png' } },
            ],
          },
        ],
      },
      false,
    );
    expect(req.messages[0]?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } },
    ]);
  });
});

describe('AnthropicClient non-stream', () => {
  it('translates request headers, text + tool_use, usage and stop reason', async () => {
    const base = await serve((res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-x',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 's' },
            { type: 'text', text: 'Let me ' },
            { type: 'text', text: 'check.' },
            { type: 'tool_use', id: 'tu_1', name: 'lookup', input: { q: 'x' } },
          ],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 3,
            output_tokens: 7,
          },
        }),
      );
    });
    const result = expectOk(await client(`${base}/`).chat(hello, { stream: false }));
    const json = JSON.parse(await readBodyText(result)) as unknown;
    result.dispose();

    expect(lastRequest?.url).toBe('/v1/messages');
    expect(lastRequest?.headers['x-api-key']).toBe('sk-ant-fixture');
    expect(lastRequest?.headers['anthropic-version']).toBe('2023-06-01');
    expect(lastRequest?.headers.authorization).toBeUndefined();
    expect(lastRequest?.body.stream).toBe(false);

    expect(json).toEqual({
      id: 'chatcmpl-msg_1',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'claude-x',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Let me check.',
            tool_calls: [
              {
                id: 'tu_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"x"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 18,
        completion_tokens: 7,
        total_tokens: 25,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    });
  });

  it('uses null content when there is no text and maps max_tokens to length', async () => {
    const base = await serve((res) =>
      res.end(
        JSON.stringify({
          id: 'm',
          type: 'message',
          model: 'c',
          content: [],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      ),
    );
    const result = expectOk(await client(base).chat(hello, { stream: false }));
    const json = JSON.parse(await readBodyText(result)) as Completion;
    expect(json.choices[0]?.message.content).toBeNull();
    expect(json.choices[0]?.finish_reason).toBe('length');
  });

  it('rejects untranslatable requests locally with a 400 and makes no upstream call', async () => {
    const base = await serve((res) => res.end('{}'));
    const bad = {
      model: 'm',
      messages: [
        {
          role: 'assistant',
          tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{oops' } }],
        },
      ],
    };
    const result = await client(base).chat(bad, { stream: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('http');
      expect(result.error.status).toBe(400);
      expect(isRetryable(result.error)).toBe(false);
    }
    expect(lastRequest).toBeUndefined();
  });

  it('maps a 529 overloaded response to a retryable UpstreamError', async () => {
    const base = await serve((res) => {
      res.setHeader('retry-after', '3');
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        }),
      );
    }, 529);
    const result = await client(base).chat(hello, { stream: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.status).toBe(529);
      expect(result.error.retryAfter).toBe(3);
      expect(result.error.upstreamType).toBe('overloaded_error');
      expect(result.error.upstreamMessage).toBe('Overloaded');
      expect(isRetryable(result.error)).toBe(true);
    }
  });
});

describe('AnthropicClient stream', () => {
  const toolStream = sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_s',
          type: 'message',
          role: 'assistant',
          model: 'claude-x',
          content: [],
          usage: { input_tokens: 12, cache_read_input_tokens: 4, output_tokens: 1 },
        },
      },
    ],
    ['ping', { type: 'ping' }],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'tu_a', name: 'f', input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"a":' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '1}' },
      },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 3,
        content_block: { type: 'tool_use', id: 'tu_b', name: 'g', input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 3,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 3 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 20 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]);

  async function stream(payload: string, body: object, split = false): Promise<Frame[]> {
    const base = await serve((res) => {
      res.setHeader('content-type', 'text/event-stream');
      if (split) {
        const mid = Math.floor(payload.length / 2);
        res.write(payload.slice(0, mid));
        setTimeout(() => res.end(payload.slice(mid)), 10);
      } else {
        res.end(payload);
      }
    });
    const result = expectOk(await client(base).chat(body, { stream: true }));
    const text = await readBodyText(result);
    result.dispose();
    return parseFrames(text);
  }

  it('translates deltas with a running tool index and a usage-only final chunk', async () => {
    const frames = await stream(toolStream, {
      ...hello,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(lastRequest?.body.stream).toBe(true);
    expect(lastRequest?.body.stream_options).toBeUndefined();

    expect(frames.at(-1)).toEqual(DONE);
    const chunks = frames.slice(0, -1);
    expect(new Set(chunks.map((c) => c.id))).toEqual(new Set(['chatcmpl-msg_s']));
    expect(new Set(chunks.map((c) => c.created))).toEqual(new Set([1_700_000_000]));
    expect(chunks[0]?.choices[0]?.delta).toEqual({ role: 'assistant', content: '' });

    const deltas = chunks.slice(0, -2).map((c) => c.choices[0]?.delta);
    expect(deltas).toEqual([
      { role: 'assistant', content: '' },
      { content: 'Hel' },
      { content: 'lo' },
      {
        tool_calls: [
          { index: 0, id: 'tu_a', type: 'function', function: { name: 'f', arguments: '' } },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: '{"a":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
      {
        tool_calls: [
          { index: 1, id: 'tu_b', type: 'function', function: { name: 'g', arguments: '' } },
        ],
      },
      { tool_calls: [{ index: 1, function: { arguments: '{}' } }] },
    ]);

    const finish = chunks.at(-2);
    expect(finish?.choices[0]?.finish_reason).toBe('tool_calls');
    expect(finish?.usage).toBeNull();
    const usage = chunks.at(-1);
    expect(usage?.choices).toEqual([]);
    expect(usage?.usage).toEqual({
      prompt_tokens: 16,
      completion_tokens: 20,
      total_tokens: 36,
      prompt_tokens_details: { cached_tokens: 4 },
    });
  });

  it('emits no usage anywhere unless include_usage is requested, and survives split chunks', async () => {
    const frames = await stream(toolStream, { ...hello, stream: true }, true);
    expect(frames.at(-1)).toEqual(DONE);
    expect(frames.some((f) => 'usage' in f)).toBe(false);
    expect(frames.filter((f) => !f.done && f.choices.length === 0)).toHaveLength(0);
  });

  it('turns an error event into an OpenAI-shaped error event and ends without [DONE]', async () => {
    const payload = sse([
      [
        'message_start',
        { type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } },
      ],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      ],
      ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const frames = await stream(payload, { ...hello, stream: true });
    expect(frames).toHaveLength(3);
    expect(frames[2]).toEqual({
      choices: [],
      error: { message: 'Overloaded', type: 'overloaded_error', code: 'overloaded_error' },
    });
  });

  it('reports a truncated upstream stream as an error event', async () => {
    const payload = sse([
      ['message_start', { type: 'message_start', message: { id: 'm', model: 'c' } }],
    ]);
    const frames = await stream(payload, { ...hello, stream: true });
    expect(frames.at(-1)?.error?.code).toBe('upstream_stream_truncated');
    expect(frames.some((f) => f.done)).toBe(false);
  });

  it('emits the block input as arguments when a tool_use streams no argument bytes', async () => {
    const payload = sse([
      ['message_start', { type: 'message_start', message: { id: 'm', model: 'c' } }],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 't1', name: 'now', input: {} },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 't2', name: 'add', input: {} },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"a":1}' },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const frames = await stream(payload, { ...hello, stream: true });
    const args = frames
      .flatMap(
        (f) =>
          (f.choices[0]?.delta.tool_calls ?? []) as Array<{
            index: number;
            function?: { arguments: string };
          }>,
      )
      .map((t) => [t.index, t.function?.arguments]);
    expect(args).toEqual([
      [0, ''],
      [0, '{}'],
      [1, ''],
      [1, '{"a":1}'],
    ]);
  });

  it('ends the stream with upstream_bad_event on invalid JSON, but ignores unknown events', async () => {
    const payload =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"c"}}\n\n' +
      'event: future_thing\ndata: {"type":"future_thing"}\n\n' +
      'event: content_block_delta\ndata: {not json\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const frames = await stream(payload, { ...hello, stream: true });
    expect(frames[0]?.choices[0]?.delta?.role).toBe('assistant');
    expect(frames.at(-1)?.error?.code).toBe('upstream_bad_event');
    expect(frames.some((f) => f.done)).toBe(false);
    expect(frames).toHaveLength(2);
  });

  it('times out on raw upstream silence, not on pings that produce no output', async () => {
    const base = await serve((res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write(
        sse([['message_start', { type: 'message_start', message: { id: 'm', model: 'c' } }]]),
      );
      let n = 0;
      const ping = setInterval(() => {
        n += 1;
        res.write(sse([['ping', { type: 'ping' }]]));
        if (n === 6) {
          clearInterval(ping);
          res.end(sse([['message_stop', { type: 'message_stop' }]]));
        }
      }, 30);
    });
    const ok = expectOk(
      await client(base, { streamIdleTimeoutMs: 80 }).chat(
        { ...hello, stream: true },
        { stream: true },
      ),
    );
    expect(ok.idleTimeoutManaged).toBe(true);
    const chunks: Uint8Array[] = [];
    for await (const c of readWithIdleTimeout(ok, 80)) chunks.push(c);
    ok.dispose();
    expect(Buffer.concat(chunks).toString()).toContain('[DONE]');

    const stalled = await serve((res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write(
        sse([['message_start', { type: 'message_start', message: { id: 'm', model: 'c' } }]]),
      );
    });
    const bad = expectOk(
      await client(stalled, { streamIdleTimeoutMs: 60 }).chat(
        { ...hello, stream: true },
        { stream: true },
      ),
    );
    await expect(
      (async () => {
        for await (const c of readWithIdleTimeout(bad, 60)) void c;
      })(),
    ).rejects.toMatchObject({ kind: 'timeout' });
    bad.dispose();
  });
});
