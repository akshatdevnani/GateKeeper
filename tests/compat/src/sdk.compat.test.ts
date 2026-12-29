import OpenAI, { APIError, APIUserAbortError, AuthenticationError, NotFoundError } from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, uniqueRequestId, waitForUsage } from './harness.ts';
import type { Stack } from './harness.ts';

let stack: Stack;
let client: OpenAI;

const MODEL = 'mock/mock-small';
const LONG_PROMPT =
  'please count slowly through the following words one after another until the very end of this sentence';

beforeAll(async () => {
  stack = await startStack({
    bodyLimitBytes: 65_536,
    mockChunkDelayMs: 50,
    redisUrl: process.env['TEST_REDIS_URL'] || 'redis://127.0.0.1:16379/15',
  });
  // Only baseURL and apiKey differ from a plain OpenAI setup.
  client = new OpenAI({ baseURL: stack.baseURL, apiKey: stack.apiKey, maxRetries: 0 });
});

afterAll(async () => {
  await stack?.stop();
});

describe('openai SDK against the gateway', () => {
  it('models.list() returns the configured mock models', async () => {
    const ids: string[] = [];
    for await (const model of client.models.list()) ids.push(model.id);
    expect(ids).toEqual(expect.arrayContaining(['mock/mock-small', 'mock/mock-large']));
  });

  it('non-stream: typed response, usage, x-request-id and its usage row', async () => {
    const requestId = uniqueRequestId('compat-ns');
    const { data, response } = await client.chat.completions
      .create(
        { model: MODEL, messages: [{ role: 'user', content: 'hello there gateway' }] },
        { headers: { 'x-request-id': requestId } },
      )
      .withResponse();
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect(data.object).toBe('chat.completion');
    expect(data.choices[0]?.message.content).toContain('Mock reply to');
    expect(data.usage?.prompt_tokens).toBeGreaterThan(0);
    expect(data.usage?.completion_tokens).toBeGreaterThan(0);

    const row = await waitForUsage(stack, requestId);
    expect(row).toMatchObject({
      provider: 'mock',
      model: 'mock-small',
      input_tokens: data.usage?.prompt_tokens,
      output_tokens: data.usage?.completion_tokens,
      usage_estimated: false,
      status: 200,
      error_code: null,
    });
    expect(Number(row.cost_micros)).toBeGreaterThan(0);
    expect(row.row_uid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a caller-supplied x-request-id', async () => {
    const id = uniqueRequestId('compat-echo');
    const completion = await client.chat.completions.create(
      { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
      { headers: { 'x-request-id': id } },
    );
    expect(completion._request_id).toBe(id);
  });

  it('stream: content deltas, then a final usage chunk with empty choices', async () => {
    const stream = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: 'user', content: 'hello there gateway' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    const chunks = [];
    let text = '';
    for await (const chunk of stream) {
      chunks.push(chunk);
      text += chunk.choices[0]?.delta.content ?? '';
    }
    expect(text).toContain('Mock reply to');
    const last = chunks.at(-1);
    expect(last?.choices).toEqual([]);
    expect(last?.usage?.completion_tokens).toBeGreaterThan(0);
    expect(chunks.some((c) => c.choices[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('stream repeated twice: the second is an exact cache hit with identical text', async () => {
    const params = {
      model: MODEL,
      temperature: 0,
      messages: [{ role: 'user' as const, content: `cache probe ${uniqueRequestId('c')}` }],
      stream: true as const,
    };
    const read = async () => {
      const { data, response } = await client.chat.completions.create(params).withResponse();
      let text = '';
      for await (const chunk of data) text += chunk.choices[0]?.delta.content ?? '';
      return { text, cache: response.headers.get('x-gatekeeper-cache') };
    };
    const first = await read();
    expect(first.cache).toBe('miss');
    expect(first.text).toContain('Mock reply to');
    // The store is asynchronous (after [DONE]), so poll briefly.
    let second = await read();
    for (let i = 0; i < 20 && second.cache !== 'hit'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      second = await read();
    }
    expect(second.cache).toBe('hit');
    expect(second.text).toBe(first.text);
  });
  it('stream helper: finalChatCompletion() resolves with the content', async () => {
    const runner = client.chat.completions.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'hello there gateway' }],
      stream_options: { include_usage: true },
    });
    const final = await runner.finalChatCompletion();
    expect(final.choices[0]?.message.content).toContain('Mock reply to');
    expect(final.usage?.total_tokens).toBeGreaterThan(0);
  });

  it('abort mid-stream (helper): APIUserAbortError and a client_closed_request usage row', async () => {
    const controller = new AbortController();
    const id = uniqueRequestId('compat-abort');
    const runner = client.chat.completions.stream(
      { model: MODEL, messages: [{ role: 'user', content: LONG_PROMPT }] },
      { headers: { 'x-request-id': id }, signal: controller.signal },
    );
    let seen = 0;
    runner.on('content', () => {
      if (++seen === 2) controller.abort();
    });
    await expect(runner.finalChatCompletion()).rejects.toBeInstanceOf(APIUserAbortError);
    const row = await waitForUsage(stack, id);
    expect(row).toMatchObject({
      client_aborted: true,
      error_code: 'client_closed_request',
      status: 200,
    });
  });

  // The SDK's raw Stream iterator treats a user abort as a normal end of iteration (it does not
  // throw), so only the helper above surfaces APIUserAbortError mid-stream.
  it('abort mid-stream (raw iterator): iteration stops and the row is client_closed_request', async () => {
    const controller = new AbortController();
    const id = uniqueRequestId('compat-abort-raw');
    const stream = await client.chat.completions.create(
      { model: MODEL, messages: [{ role: 'user', content: LONG_PROMPT }], stream: true },
      { headers: { 'x-request-id': id }, signal: controller.signal },
    );
    let seen = 0;
    for await (const chunk of stream) {
      if (chunk.choices[0]?.delta.content) seen++;
      if (seen === 2) controller.abort();
    }
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(seen).toBeLessThan(12);
    const row = await waitForUsage(stack, id);
    expect(row).toMatchObject({
      client_aborted: true,
      error_code: 'client_closed_request',
      status: 200,
    });
  });

  it('streamed request id and usage row match', async () => {
    const requestId = uniqueRequestId('compat-stream');
    const { data: stream, response } = await client.chat.completions
      .create(
        {
          model: MODEL,
          messages: [{ role: 'user', content: 'hello there gateway' }],
          stream: true,
          stream_options: { include_usage: true },
        },
        { headers: { 'x-request-id': requestId } },
      )
      .withResponse();
    expect(response.headers.get('x-request-id')).toBe(requestId);
    let completion = 0;
    for await (const chunk of stream) completion = chunk.usage?.completion_tokens ?? completion;
    const row = await waitForUsage(stack, requestId);
    expect(row).toMatchObject({ output_tokens: completion, usage_estimated: false, status: 200 });
    expect(Number(row.cost_micros)).toBeGreaterThan(0);
  });

  // The SDK tolerates a stream that just ends, so check the wire format directly.
  it('wire: SSE content-type and the last event is exactly "data: [DONE]"', async () => {
    const res = await fetch(`${stack.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${stack.apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: 'hello there gateway' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const events = (await res.text()).split(/\r?\n\r?\n/).filter((e) => e.trim() !== '');
    expect(events.length).toBeGreaterThan(2);
    expect(events.at(-1)?.trim()).toBe('data: [DONE]');
    expect(events.filter((e) => e.trim() === 'data: [DONE]')).toHaveLength(1);
  });
});

describe('errors map to SDK classes', () => {
  it('a bad key is an AuthenticationError (401 invalid_api_key)', async () => {
    const bad = new OpenAI({
      baseURL: stack.baseURL,
      apiKey: `gk_${'A'.repeat(43)}`,
      maxRetries: 0,
    });
    const err = await bad.models.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err).toMatchObject({
      status: 401,
      code: 'invalid_api_key',
      type: 'authentication_error',
    });
  });

  it('an unknown model is a NotFoundError (404 model_not_found)', async () => {
    const err = await client.chat.completions
      .create({ model: 'nope/model', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ status: 404, code: 'model_not_found' });
  });

  it('an oversized body is an APIError (413 request_too_large)', async () => {
    const err = await client.chat.completions
      .create({ model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(200_000) }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect(err).toMatchObject({
      status: 413,
      code: 'request_too_large',
      type: 'invalid_request_error',
    });
  });
});
