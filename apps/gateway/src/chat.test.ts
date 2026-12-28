import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockServer } from '../../mock-provider/src/server.ts';
import type { MockStats } from '../../mock-provider/src/server.ts';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { TEST_AUTH_HEADER, TEST_DATABASE_URL, fakeDatabase } from './test-support.ts';
import { RequestTimer } from './timing.ts';

interface Harness {
  gateway: string;
  mock: string;
  logs: () => Record<string, unknown>[];
  mockStats: () => Promise<MockStats>;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function start(
  env: Record<string, string> = {},
  mockOpts: { status?: number } = {},
  upstreamHandler?: http.RequestListener,
): Promise<Harness> {
  const server: Server = upstreamHandler
    ? http.createServer(upstreamHandler)
    : createMockServer({
        models: ['mock-small', 'mock-large'],
        latencyMs: 0,
        chunkDelayMs: 0,
        ...mockOpts,
      }).server;
  const mock = await listen(server);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  const lines: Record<string, unknown>[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      cb();
    },
  });
  const app: FastifyInstance = buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      MOCK_BASE_URL: `${mock}/v1`,
      ...env,
    }),
    {
      logStream,
      db: fakeDatabase(),
      // Test-only: lets one mock instance simulate per-request faults.
      upstreamHeaders: (headers) =>
        Object.fromEntries(
          Object.entries(headers).filter(
            (e): e is [string, string] => e[0].startsWith('x-mock-') && typeof e[1] === 'string',
          ),
        ),
    },
  );
  const gateway = await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => app.close());

  return {
    gateway,
    mock,
    logs: () => lines,
    mockStats: async () => (await (await fetch(`${mock}/_mock/stats`)).json()) as MockStats,
  };
}

async function eventually<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await fn();
    if (ok(value) || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
}

function chat(
  h: Harness,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${h.gateway}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...TEST_AUTH_HEADER, ...headers },
    body: JSON.stringify({
      model: 'mock/mock-small',
      messages: [{ role: 'user', content: 'hello there gateway' }],
      ...body,
    }),
    signal,
  });
}

function dataLines(text: string): string[] {
  return text
    .split('\n\n')
    .filter((b) => b.startsWith('data: '))
    .map((b) => b.slice(6));
}

function chatLog(h: Harness): Record<string, unknown> | undefined {
  return h.logs().find((l) => l['msg'] === 'chat completed');
}

interface ErrorBody {
  error: { message: string; type: string; param: string | null; code: string | null };
}

describe('validation', () => {
  it('400s a missing messages array with the field as param', async () => {
    const h = await start();
    const res = await chat(h, { messages: undefined });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error).toMatchObject({ type: 'invalid_request_error', param: 'messages' });
  });

  it('400s n != 1 and points at n', async () => {
    const h = await start();
    const res = await chat(h, { n: 2 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.param).toBe('n');
  });

  it('400s a message without a role with a nested param', async () => {
    const h = await start();
    const res = await chat(h, { messages: [{ content: 'x' }] });
    expect(((await res.json()) as ErrorBody).error.param).toBe('messages.0.role');
  });

  it('404s an unknown model', async () => {
    const h = await start();
    const res = await chat(h, { model: 'mock/nope' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorBody).error).toMatchObject({ code: 'model_not_found' });
    expect((await h.mockStats()).requests).toBe(0);
  });
});

describe('non-stream', () => {
  it('returns the provider body unchanged apart from the upstream model', async () => {
    const h = await start();
    const body = { messages: [{ role: 'user', content: 'hello there gateway' }] };
    const res = await chat(h, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-gatekeeper-provider')).toBe('mock');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('content-type')).toContain('application/json');

    const direct = (await (
      await fetch(`${h.mock}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-small', ...body }),
      })
    ).json()) as Record<string, unknown>;
    const viaGateway = (await res.json()) as Record<string, unknown>;
    expect(viaGateway['model']).toBe('mock-small');
    const strip = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'id' && k !== 'created'));
    expect(strip(viaGateway)).toEqual(strip(direct));
  });

  it('logs one usage record with tokens and timings, and no content', async () => {
    const h = await start();
    const res = await chat(h, {});
    const id = res.headers.get('x-request-id');
    await res.text();
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log).toMatchObject({
      request_id: id,
      tenant_id: '22222222-2222-4222-8222-222222222222',
      key_id: '11111111-1111-4111-8111-111111111111',
      provider: 'mock',
      model: 'mock/mock-small',
      upstream_model: 'mock-small',
      stream: false,
      status: 'ok',
      http_status: 200,
      ttft_ms: null,
    });
    expect(log?.['input_tokens']).toBeGreaterThan(0);
    expect(log?.['output_tokens']).toBeGreaterThan(0);
    expect(log?.['overhead_ms']).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(h.logs())).not.toContain('hello there gateway');
  });
});

describe('stream', () => {
  it('forwards content chunks and [DONE]; hides the usage chunk unless requested', async () => {
    const h = await start();
    const res = await chat(h, { stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-gatekeeper-provider')).toBe('mock');
    expect(res.headers.get('x-request-id')).toBeTruthy();

    const data = dataLines(await res.text());
    expect(data.at(-1)).toBe('[DONE]');
    const chunks = data.slice(0, -1).map((d) => JSON.parse(d) as Record<string, unknown>);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.some((c) => c['usage'] !== null && c['usage'] !== undefined)).toBe(false);
    expect(chunks.some((c) => Array.isArray(c['choices']) && c['choices'].length === 0)).toBe(
      false,
    );

    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log).toMatchObject({ stream: true, status: 'ok', http_status: 200 });
    expect(log?.['input_tokens']).toBeGreaterThan(0);
    expect(log?.['output_tokens']).toBeGreaterThan(0);
    expect(log?.['ttft_ms']).toBeGreaterThanOrEqual(0);
  });

  it('forwards the usage chunk when the client asked for it', async () => {
    const h = await start();
    const res = await chat(h, { stream: true, stream_options: { include_usage: true } });
    const chunks = dataLines(await res.text())
      .filter((d) => d !== '[DONE]')
      .map((d) => JSON.parse(d) as Record<string, unknown>);
    const usageChunk = chunks.find((c) => Array.isArray(c['choices']) && c['choices'].length === 0);
    expect(usageChunk?.['usage']).toHaveProperty('prompt_tokens');
  });

  it('emits an error event and no [DONE] when the provider dies mid-stream', async () => {
    const h = await start();
    const res = await chat(h, { stream: true }, { 'x-mock-fail-after-chunks': '2' });
    expect(res.status).toBe(200);
    const text = await res.text();
    const data = dataLines(text);
    expect(data).not.toContain('[DONE]');
    expect(data.length).toBe(4); // role + 2 content chunks + error
    expect(JSON.parse(data.at(-1) as string)).toEqual({
      error: {
        message: 'The upstream provider stream failed.',
        type: 'api_error',
        param: null,
        code: 'upstream_stream_error',
      },
    });
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log?.['status']).toBe('upstream_error');
  });

  it('emits an error event when the provider goes idle mid-stream', async () => {
    const h = await start({ UPSTREAM_IDLE_TIMEOUT_MS: '100' });
    const res = await chat(h, { stream: true }, { 'x-mock-chunk-delay-ms': '500' });
    const data = dataLines(await res.text());
    expect(data).not.toContain('[DONE]');
    expect((JSON.parse(data.at(-1) as string) as ErrorBody).error.code).toBe(
      'upstream_stream_error',
    );
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log?.['status']).toBe('timeout');
    const stats = await eventually(
      () => h.mockStats(),
      (s) => s.aborted === 1,
    );
    expect(stats.aborted).toBe(1);
  });

  it('aborts the upstream call when the client disconnects', async () => {
    const h = await start();
    const ac = new AbortController();
    const res = await chat(
      h,
      { stream: true },
      { 'x-mock-chunk-delay-ms': '100', 'x-mock-chunks': '200' },
      ac.signal,
    );
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    ac.abort();
    await reader.cancel().catch(() => undefined);

    const stats = await eventually(
      () => h.mockStats(),
      (s) => s.aborted === 1,
    );
    expect(stats.aborted).toBe(1);
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log).toMatchObject({ status: 'client_aborted', stream: true });
  });
});

describe('upstream error mapping (before the first byte)', () => {
  const cases: [number, number, string][] = [
    [400, 400, 'upstream_invalid_request'],
    [401, 502, 'upstream_auth_error'],
    [429, 503, 'upstream_rate_limited'],
    [503, 502, 'upstream_error'],
  ];

  for (const stream of [false, true]) {
    for (const [mockStatus, status, code] of cases) {
      it(`maps upstream ${mockStatus} to ${status} ${code} (stream: ${stream})`, async () => {
        const h = await start();
        const res = await chat(
          h,
          { stream },
          { 'x-mock-status': String(mockStatus), 'x-mock-retry-after': '5' },
        );
        expect(res.status).toBe(status);
        expect(res.headers.get('x-request-id')).toBeTruthy();
        expect(res.headers.get('content-type')).toContain('application/json');
        const body = (await res.json()) as ErrorBody;
        expect(body.error.code).toBe(code);
        if (mockStatus === 400) {
          expect(body.error.message).toBe('Mock error 400 (forced).');
          expect(body.error.type).toBe('invalid_request_error');
        } else {
          expect(body.error.message).toMatch(/^Upstream unavailable\. Request id: /);
        }
        expect(res.headers.get('retry-after')).toBe(mockStatus === 429 ? '5' : null);
        const log = await eventually(
          () => chatLog(h),
          (l) => l !== undefined,
        );
        expect(log).toMatchObject({ status: 'upstream_error', http_status: status });
      });
    }
  }

  it('maps an upstream 404 (unknown model upstream) to 502 upstream_model_not_found', async () => {
    const h = await start({ MOCK_MODELS: 'ghost' });
    const res = await chat(h, { model: 'mock/ghost' });
    expect(res.status).toBe(502);
    expect(((await res.json()) as ErrorBody).error.code).toBe('upstream_model_not_found');
  });

  it('maps a whole-instance outage configured on the mock', async () => {
    const h = await start({}, { status: 503 });
    const res = await chat(h, {});
    expect(res.status).toBe(502);
  });

  it('504s when the provider never answers, and cancels the upstream call', async () => {
    const h = await start({ UPSTREAM_HEADERS_TIMEOUT_MS: '100' });
    const started = Date.now();
    const res = await chat(h, {}, { 'x-mock-hang': '1' });
    expect(res.status).toBe(504);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(((await res.json()) as ErrorBody).error.code).toBe('upstream_timeout');
    const stats = await eventually(
      () => h.mockStats(),
      (s) => s.aborted === 1,
    );
    expect(stats.aborted).toBe(1);
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log?.['status']).toBe('timeout');
  });

  it('504s a non-stream body that stalls past the total timeout', async () => {
    const h = await start({ UPSTREAM_TOTAL_TIMEOUT_MS: '100' });
    const res = await chat(h, {}, { 'x-mock-latency-ms': '600' });
    expect(res.status).toBe(504);
  });
});

const CONTENT = 'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n';
const USAGE_ONLY = 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n';

/** A loopback upstream that writes `chunks` as an SSE stream, then closes or goes idle. */
function sseUpstream(chunks: string[], keepOpen = false): http.RequestListener {
  return (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of chunks) res.write(c);
    if (!keepOpen) res.end();
  };
}

describe('upstream error text is untrusted', () => {
  const KEY = 'provider-secret-key-123';

  it('redacts keys and bearer tokens from a 400 message, in the body and the logs', async () => {
    const message = `bad key ${KEY} sk-abcdefgh12345 and Bearer xyz.token here`;
    const h = await start({ MOCK_API_KEY: KEY }, {}, (req, res) => {
      req.resume();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message, type: 'invalid_request_error', code: 'bad' } }));
    });
    const res = await chat(h, {});
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('[redacted]');
    for (const secret of [KEY, 'Bearer xyz', 'xyz.token', 'sk-abcdefgh12345']) {
      expect(text).not.toContain(secret);
    }
    await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    const logs = JSON.stringify(h.logs());
    for (const secret of [KEY, 'Bearer xyz', 'sk-abcdefgh12345', 'bad key']) {
      expect(logs).not.toContain(secret);
    }
    expect(h.logs().some((l) => l['upstream_message_length'] === message.length)).toBe(true);
  });

  it('truncates long messages and never uses raw non-JSON bodies', async () => {
    const long = await start({}, {}, (req, res) => {
      req.resume();
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'x'.repeat(2000) } }));
    });
    const body = (await (await chat(long, {})).json()) as ErrorBody;
    expect(body.error.message).toHaveLength(500);

    const raw = await start({}, {}, (req, res) => {
      req.resume();
      res.writeHead(400);
      res.end('internal detail: Bearer abc');
    });
    const rawBody = (await (await chat(raw, {})).json()) as ErrorBody;
    expect(rawBody.error.message).toBe('The upstream provider rejected the request.');
  });

  it('replaces an in-band SSE error event with a gateway-generated one and no [DONE]', async () => {
    const h = await start(
      {},
      {},
      sseUpstream([
        CONTENT,
        'data: {"error":{"message":"secret upstream detail"}}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    const text = await (await chat(h, { stream: true })).text();
    expect(text).not.toContain('secret upstream detail');
    expect(text).not.toContain('[DONE]');
    expect(JSON.parse(dataLines(text).at(-1) as string)).toEqual({
      error: {
        message: 'The upstream provider reported an error.',
        type: 'api_error',
        param: null,
        code: 'upstream_stream_error',
      },
    });
  });
});

describe('stream edge cases (loopback upstream)', () => {
  it('processes the parser flush at EOF so a CR-terminated [DONE] is forwarded', async () => {
    const h = await start({}, {}, sseUpstream([CONTENT, 'data: [DONE]\r\r']));
    const text = await (await chat(h, { stream: true })).text();
    expect(text).toContain('data: [DONE]');
    expect(text).not.toContain('upstream_stream_error');
  });

  it('does not commit 200 for a dropped usage-only first event', async () => {
    const h = await start(
      { UPSTREAM_IDLE_TIMEOUT_MS: '100' },
      {},
      sseUpstream([': hb\n\n', USAGE_ONLY], true),
    );
    const res = await chat(h, { stream: true });
    expect(res.status).toBe(504);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as ErrorBody).error.code).toBe('upstream_timeout');
  });

  it('502s when the first event is not JSON, before committing', async () => {
    const h = await start({}, {}, sseUpstream(['data: not json\n\n']));
    const res = await chat(h, { stream: true });
    expect(res.status).toBe(502);
  });

  it('classifies by parsed JSON, so an escaped member name cannot smuggle a usage chunk', async () => {
    const escaped =
      'data: {"choices":[],"\\u0075sage":{"prompt_tokens":3,"completion_tokens":4}}\n\n';
    const h = await start({}, {}, sseUpstream([CONTENT, escaped, 'data: [DONE]\n\n']));
    const text = await (await chat(h, { stream: true })).text();
    expect(text).not.toContain('sage');
    expect(dataLines(text)).toHaveLength(2);
  });

  it('forwards heartbeat comments once the response has started', async () => {
    const h = await start({}, {}, sseUpstream([CONTENT, ': heartbeat\n\n', 'data: [DONE]\n\n']));
    const text = await (await chat(h, { stream: true })).text();
    expect(text).toContain(': heartbeat\n\n');
    expect(text.indexOf(': heartbeat')).toBeGreaterThan(text.indexOf('"hi"'));
    expect(text.indexOf(': heartbeat')).toBeLessThan(text.indexOf('[DONE]'));
  });

  it('keeps the known status when the upstream error body stalls', async () => {
    const h = await start({}, {}, (req, res) => {
      req.resume();
      res.writeHead(429, { 'retry-after': '5', 'content-length': '1000' });
      res.flushHeaders();
      res.write('{"error"');
    });
    const started = Date.now();
    const res = await chat(h, {});
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(((await res.json()) as ErrorBody).error.code).toBe('upstream_rate_limited');
  }, 10_000);

  it('records ttft on the first reasoning delta from a reasoning model', async () => {
    const reasoning =
      'data: {"choices":[{"index":0,"delta":{"reasoning":"thinking"},"finish_reason":null}]}\n\n';
    const h = await start({}, {}, sseUpstream([reasoning, 'data: [DONE]\n\n']));
    await (await chat(h, { stream: true })).text();
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log?.['ttft_ms']).toEqual(expect.any(Number));
  });

  it('logs timing fields with ttft <= latency', async () => {
    const h = await start();
    await (await chat(h, { stream: true })).text();
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    const num = (k: string): number => log?.[k] as number;
    expect(num('downstream_wait_ms')).toBeGreaterThanOrEqual(0);
    expect(num('ttft_ms')).toBeLessThanOrEqual(num('latency_ms'));
    expect(num('upstream_ms') + num('downstream_wait_ms')).toBeLessThanOrEqual(
      num('latency_ms') + 0.05,
    );
  });
});

describe('RequestTimer', () => {
  it('separates upstream waits from slow-client waits and records ttft before drain', async () => {
    let now = 0;
    const timer = new RequestTimer(() => now);
    const slow = (ms: number) => (): Promise<void> => {
      now += ms;
      return Promise.resolve();
    };
    await timer.upstream(slow(40));
    timer.markFirstContent();
    await timer.downstream(slow(500)); // slow writer: backpressure
    await timer.upstream(slow(10));
    now += 5; // gateway work
    expect(timer.snapshot()).toEqual({
      latencyMs: 555,
      upstreamMs: 50,
      downstreamWaitMs: 500,
      overheadMs: 5,
      ttftMs: 40,
    });
  });
});

describe('rejected requests are recorded', () => {
  it('logs a chat completed record for a 400 validation failure', async () => {
    const h = await start();
    expect((await chat(h, { messages: undefined })).status).toBe(400);
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log).toMatchObject({
      status: 'rejected',
      http_status: 400,
      provider: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      upstream_ms: null,
    });
  });

  it('logs a 404 for an unknown model', async () => {
    const h = await start();
    await chat(h, { model: 'mock/nope' });
    const log = await eventually(
      () => chatLog(h),
      (l) => l !== undefined,
    );
    expect(log).toMatchObject({ status: 'rejected', http_status: 404, provider: null });
  });
});
