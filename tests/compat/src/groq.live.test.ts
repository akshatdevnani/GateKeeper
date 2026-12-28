import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, uniqueRequestId, waitForUsage } from './harness.ts';
import type { Stack } from './harness.ts';

const MODEL = 'groq/openai/gpt-oss-20b';
const LIVE = process.env['GK_LIVE'] === '1';

// Reasoning model: a tiny max_tokens can be spent on reasoning and leave content empty, so only
// the shape and the usage are asserted, never the text.
describe.skipIf(!LIVE)('live Groq free tier through the gateway', () => {
  let stack: Stack;
  let client: OpenAI;

  beforeAll(async () => {
    const groqApiKey = process.env['GROQ_API_KEY'];
    if (!groqApiKey) throw new Error('GK_LIVE=1 needs GROQ_API_KEY (put it in .env)');
    stack = await startStack({ mock: false, groqApiKey });
    client = new OpenAI({ baseURL: stack.baseURL, apiKey: stack.apiKey, maxRetries: 0 });
  });

  afterAll(async () => {
    await stack?.stop();
  });

  it('non-stream request returns a typed completion and a usage row', async () => {
    const id = uniqueRequestId('live-ns');
    const { data } = await client.chat.completions
      .create(
        { model: MODEL, messages: [{ role: 'user', content: 'Say hi.' }], max_tokens: 200 },
        { headers: { 'x-request-id': id } },
      )
      .withResponse();
    expect(data.choices).toHaveLength(1);
    expect(data.usage?.total_tokens).toBeGreaterThan(0);
    const row = await waitForUsage(stack, id);
    expect(row).toMatchObject({ provider: 'groq', status: 200, error_code: null });
    expect(row.input_tokens).toBeGreaterThan(0);
  });

  it('stream with include_usage ends with a usage chunk', async () => {
    const id = uniqueRequestId('live-stream');
    const { data: stream } = await client.chat.completions
      .create(
        {
          model: MODEL,
          messages: [{ role: 'user', content: 'Say hi.' }],
          max_tokens: 200,
          stream: true,
          stream_options: { include_usage: true },
        },
        { headers: { 'x-request-id': id } },
      )
      .withResponse();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.at(-1)?.usage?.total_tokens).toBeGreaterThan(0);
    const row = await waitForUsage(stack, id);
    expect(row).toMatchObject({ provider: 'groq', status: 200, usage_estimated: false });
  });
});
