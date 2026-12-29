import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSystem, uniqueRequestId, waitForUsage } from './harness.ts';
import type { System } from './harness.ts';

const MODEL = 'mock/mock-small';

// Fast retries and a long breaker cooldown keep the sequence deterministic.
const RESILIENCE_ENV = {
  RETRY_MAX: '1',
  RETRY_BASE_MS: '5',
  RETRY_CAP_MS: '20',
  UPSTREAM_DEADLINE_MS: '20000',
  BREAKER_WINDOW_MS: '600000',
  BREAKER_COOLDOWN_MS: '600000',
};

function clientFor(system: System): OpenAI {
  return new OpenAI({ baseURL: system.baseURLs[0], apiKey: system.apiKey, maxRetries: 0 });
}

async function complete(
  client: OpenAI,
  requestId: string,
  model = MODEL,
): Promise<{ response: Response; provider: string | null }> {
  const { response } = await client.chat.completions
    .create(
      { model, messages: [{ role: 'user', content: 'hello fallback' }], max_tokens: 20 },
      { headers: { 'x-request-id': requestId } },
    )
    .withResponse();
  return { response, provider: response.headers.get('x-gatekeeper-provider') };
}

describe('fallback when `mock` always answers 503 and the breaker opens', () => {
  let system: System;
  let client: OpenAI;

  beforeAll(async () => {
    system = await startSystem({
      gateways: 1,
      mocks: { mock: { MOCK_STATUS: '503' }, mockb: {} },
      gatewayEnv: { ...RESILIENCE_ENV, BREAKER_FAILURES: '4' },
      tenantBudgetMicros: 100_000_000,
      rpm: 6000,
      burst: 1000,
    });
    client = clientFor(system);
  });

  afterAll(async () => {
    await system?.stop();
  });

  it('serves mock/* from mockb and records fallback + several attempts', async () => {
    // Two requests: with RETRY_MAX=1 each fails twice on `mock`, so the second one trips the breaker.
    for (const prefix of ['fb-1', 'fb-2']) {
      const requestId = uniqueRequestId(prefix);
      const { response, provider } = await complete(client, requestId);
      expect(response.status).toBe(200);
      expect(provider).toBe('mockb');
      const row = await waitForUsage(system, requestId);
      expect(row).toMatchObject({ provider: 'mockb', status: 200, fallback: true });
      expect(row.attempts).toBeGreaterThan(1);
    }
  });

  it('skips the open provider: one attempt, quick answer, also for gk/cheap', async () => {
    for (const model of [MODEL, 'gk/cheap']) {
      const requestId = uniqueRequestId('fb-open');
      const started = Date.now();
      const { response, provider } = await complete(client, requestId, model);
      const elapsedMs = Date.now() - started;
      expect(response.status).toBe(200);
      expect(provider).toBe('mockb');
      expect(elapsedMs).toBeLessThan(2000);
      const row = await waitForUsage(system, requestId);
      expect(row).toMatchObject({ provider: 'mockb', fallback: true, attempts: 1 });
    }
  });

  it('returns an error instead of falling back with x-gatekeeper-fallback: off', async () => {
    const response = await fetch(`${system.baseURLs[0]}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${system.apiKey}`,
        'content-type': 'application/json',
        'x-gatekeeper-fallback': 'off',
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: 'no fallback please' }],
        max_tokens: 20,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    expect([502, 503]).toContain(response.status);
    const body = (await response.json()) as { error: { message: string; type: string } };
    expect(body.error.message).toEqual(expect.any(String));
  });
});

describe('streaming fallback happens before the first byte', () => {
  let system: System;

  beforeAll(async () => {
    system = await startSystem({
      gateways: 1,
      mocks: { mock: { MOCK_STATUS: '503' }, mockb: {} },
      // A high threshold keeps the breaker closed, so this request really fails over mid-request.
      gatewayEnv: { ...RESILIENCE_ENV, BREAKER_FAILURES: '100' },
      tenantBudgetMicros: 100_000_000,
      rpm: 6000,
      burst: 1000,
    });
  });

  afterAll(async () => {
    await system?.stop();
  });

  it('SDK stream: content arrives from mockb and the row shows the fallback', async () => {
    const client = clientFor(system);
    const requestId = uniqueRequestId('fb-stream');
    const stream = await client.chat.completions.create(
      {
        model: MODEL,
        messages: [{ role: 'user', content: 'stream through the fallback' }],
        max_tokens: 20,
        stream: true,
        stream_options: { include_usage: true },
      },
      { headers: { 'x-request-id': requestId } },
    );
    let text = '';
    for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
    expect(text).toContain('Mock reply to');
    const row = await waitForUsage(system, requestId);
    expect(row).toMatchObject({ provider: 'mockb', status: 200, fallback: true });
    expect(row.attempts).toBeGreaterThan(1);
  });

  it('raw SSE: provider header is mockb and the stream ends with data: [DONE]', async () => {
    const response = await fetch(`${system.baseURLs[0]}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${system.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: 'raw stream check' }],
        max_tokens: 20,
        stream: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mockb');
    const text = await response.text();
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(text).toContain('"content":"Mock"');
  });
});

describe('chaos: the primary provider process dies mid-test', () => {
  let system: System;

  beforeAll(async () => {
    system = await startSystem({
      gateways: 1,
      mocks: { mock: {}, mockb: {} },
      gatewayEnv: { ...RESILIENCE_ENV, BREAKER_FAILURES: '3' },
      tenantBudgetMicros: 100_000_000,
      rpm: 6000,
      burst: 1000,
    });
  });

  afterAll(async () => {
    await system?.stop();
  });

  it('keeps answering via mockb after `mock` is killed', async () => {
    const client = clientFor(system);

    const before = uniqueRequestId('chaos-before');
    expect((await complete(client, before)).provider).toBe('mock');
    expect(await waitForUsage(system, before)).toMatchObject({ provider: 'mock', fallback: false });

    await system.mock?.kill();

    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const requestId = uniqueRequestId(`chaos-${i}`);
      ids.push(requestId);
      const { response, provider } = await complete(client, requestId);
      expect(response.status).toBe(200);
      expect(provider).toBe('mockb');
    }

    const first = await waitForUsage(system, ids[0] as string);
    expect(first).toMatchObject({ provider: 'mockb', status: 200, fallback: true });
    expect(first.attempts).toBeGreaterThan(1);
    // By the last request the breaker has opened, so `mock` is no longer even tried.
    const last = await waitForUsage(system, ids[4] as string);
    expect(last).toMatchObject({ provider: 'mockb', fallback: true, attempts: 1 });
  });
});
