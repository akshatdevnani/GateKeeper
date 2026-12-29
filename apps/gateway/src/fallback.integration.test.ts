/**
 * Integration tests for routing, retries, circuit breakers and fallback (ADR-030) and for
 * /v1/embeddings: a real gateway app over a real Postgres, talking to in-process mock providers
 * (`mock` and `mockb`) and small fake upstreams. Nothing here calls a real provider.
 */
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockServer } from '../../mock-provider/src/server.ts';
import type { MockStats } from '../../mock-provider/src/server.ts';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createDatabase } from './db/database.ts';
import { migrate } from './db/migrate.ts';
import { createKey, createTenant } from './db/repo.ts';
import { createTestDatabase } from './db/test-db.ts';
import type { TestDatabase } from './db/test-db.ts';
import { TEST_DATABASE_URL } from './test-support.ts';

const silent = { error() {}, info() {}, warn() {} };

let testDb: TestDatabase;
let apiKey: string;
let seq = 0;

interface Upstream {
  url: string;
  stats?: MockStats;
  close: () => Promise<void>;
}

const servers: Server[] = [];
const apps: Array<{ app: FastifyInstance; flush: () => Promise<void> }> = [];

function listen(server: Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );
}

/** A mock provider; `status` makes the whole instance answer with that error. */
async function mockProvider(status?: number, latencyMs = 0): Promise<Upstream> {
  const { server, stats } = createMockServer({
    models: ['mock-small', 'mock-large'],
    latencyMs,
    chunkDelayMs: 0,
    status,
  });
  const url = await listen(server);
  return { url, stats, close: () => Promise.resolve() };
}

interface Gateway {
  base: string;
  flush: () => Promise<void>;
}

async function startGateway(
  upstreams: { mock?: Upstream; mockb?: Upstream; gemini?: string },
  env: Record<string, string> = {},
): Promise<Gateway> {
  const db = createDatabase(testDb.pool, silent);
  db.close = async () => {
    db.priceBook.stop();
    await db.usageWriter.shutdown();
  };
  await db.priceBook.load();
  const app = buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      RETRY_MAX: '0',
      RETRY_BASE_MS: '1',
      RETRY_CAP_MS: '5',
      ...(upstreams.mock && { MOCK_BASE_URL: `${upstreams.mock.url}/v1` }),
      ...(upstreams.mockb && { MOCKB_BASE_URL: `${upstreams.mockb.url}/v1` }),
      ...(upstreams.gemini && { GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: upstreams.gemini }),
      ...env,
    }),
    {
      db,
      upstreamHeaders: (headers) =>
        Object.fromEntries(
          Object.entries(headers).filter(
            (e): e is [string, string] => e[0].startsWith('x-mock-') && typeof e[1] === 'string',
          ),
        ),
    },
  );
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const flush = (): Promise<void> => db.usageWriter.flush();
  apps.push({ app, flush });
  return { base, flush };
}

interface UsageDbRow {
  provider: string | null;
  model: string | null;
  route: string | null;
  status: number;
  fallback: boolean;
  attempts: number;
  client_aborted: boolean;
  error_code: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

async function usageFor(g: Gateway, requestId: string): Promise<UsageDbRow> {
  const deadline = Date.now() + 4000;
  for (;;) {
    await g.flush();
    const { rows } = await testDb.pool.query<UsageDbRow>(
      'SELECT * FROM usage WHERE request_id = $1',
      [requestId],
    );
    if (rows.length === 1) return rows[0] as UsageDbRow;
    if (Date.now() > deadline) throw new Error(`no usage row for ${requestId}`);
    await new Promise((res) => setTimeout(res, 25));
  }
}

function request(
  g: Gateway,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): { id: string; res: Promise<Response> } {
  const id = `fb-${++seq}-${Date.now()}`;
  return {
    id,
    res: fetch(`${g.base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'x-request-id': id,
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    }),
  };
}

const chat = (
  g: Gateway,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): ReturnType<typeof request> =>
  request(
    g,
    '/v1/chat/completions',
    { model: 'mock/mock-small', messages: [{ role: 'user', content: 'hello there' }], ...body },
    headers,
    signal,
  );

beforeAll(async () => {
  testDb = await createTestDatabase();
  await migrate(testDb.pool);
  const tenant = await createTenant(testDb.pool, {
    name: 'fallback-it',
    plan: 'internal',
    monthlyBudgetMicros: 5_000_000,
  });
  apiKey = (await createKey(testDb.pool, { tenantId: tenant.id, rpm: 6000, burst: 600 })).key;
});

afterAll(async () => {
  await Promise.all(apps.map((a) => a.app.close().catch(() => undefined)));
  for (const s of servers) s.closeAllConnections();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await testDb?.drop();
});

describe('fallback', () => {
  it('a 503 on the first candidate falls back to the next provider and is recorded', async () => {
    const down = await mockProvider(503);
    const up = await mockProvider();
    const g = await startGateway({ mock: down, mockb: up });

    const { id, res } = chat(g);
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mockb');
    expect(response.headers.get('x-gatekeeper-model')).toBe('mockb/mock-small');
    const json = (await response.json()) as { choices: unknown[] };
    expect(json.choices).toHaveLength(1);

    const row = await usageFor(g, id);
    expect(row).toMatchObject({
      provider: 'mockb',
      route: 'mock/mock-small',
      status: 200,
      attempts: 2,
      fallback: true,
      error_code: null,
    });
    expect(down.stats?.requests).toBe(1);
    expect(up.stats?.requests).toBe(1);
  });

  it('retries the same candidate before falling back', async () => {
    const down = await mockProvider(503);
    const up = await mockProvider();
    const g = await startGateway({ mock: down, mockb: up }, { RETRY_MAX: '2' });

    const { id, res } = chat(g);
    expect((await res).status).toBe(200);
    const row = await usageFor(g, id);
    expect(row).toMatchObject({ attempts: 4, fallback: true });
    expect(down.stats?.requests).toBe(3);
  });

  it('a single healthy candidate behaves as before: one attempt, no fallback', async () => {
    const up = await mockProvider();
    const g = await startGateway({ mock: up });
    const { id, res } = chat(g);
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-model')).toBe('mock/mock-small');
    expect(await usageFor(g, id)).toMatchObject({ attempts: 1, fallback: false });
  });

  it('does not fall back on a 400 (the request is at fault)', async () => {
    const bad = await mockProvider(400);
    const up = await mockProvider();
    const g = await startGateway({ mock: bad, mockb: up });
    const { id, res } = chat(g);
    const response = await res;
    expect(response.status).toBe(400);
    expect(up.stats?.requests).toBe(0);
    expect(await usageFor(g, id)).toMatchObject({ attempts: 1, fallback: false, status: 400 });
  });

  it('x-gatekeeper-fallback: off pins the request to the requested model', async () => {
    const down = await mockProvider(503);
    const up = await mockProvider();
    const g = await startGateway({ mock: down, mockb: up });
    const { res } = chat(g, {}, { 'x-gatekeeper-fallback': 'off' });
    expect((await res).status).toBe(502);
    expect(up.stats?.requests).toBe(0);
  });

  it('an open breaker skips the provider without calling it', async () => {
    const down = await mockProvider(503);
    const up = await mockProvider();
    const g = await startGateway({ mock: down, mockb: up }, { BREAKER_FAILURES: '1' });

    expect((await chat(g).res).status).toBe(200);
    expect(down.stats?.requests).toBe(1);

    const second = chat(g);
    expect((await second.res).status).toBe(200);
    expect(down.stats?.requests).toBe(1);
    expect(up.stats?.requests).toBe(2);
    // The skipped provider was never called, so this request made a single attempt.
    expect(await usageFor(g, second.id)).toMatchObject({
      provider: 'mockb',
      attempts: 1,
      fallback: true,
    });
  });

  it('503 all_providers_unavailable when every candidate is skipped', async () => {
    const a = await mockProvider(503);
    const b = await mockProvider(503);
    const g = await startGateway({ mock: a, mockb: b }, { BREAKER_FAILURES: '1' });

    expect((await chat(g).res).status).toBe(502);
    const second = chat(g);
    const response = await second.res;
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'all_providers_unavailable',
    );
    expect(a.stats?.requests).toBe(1);
    expect(b.stats?.requests).toBe(1);
    expect(await usageFor(g, second.id)).toMatchObject({
      status: 503,
      attempts: 0,
      provider: null,
      model: null,
      fallback: false,
      error_code: 'all_providers_unavailable',
    });
  });

  it('a client abort during backoff stops the retries and records client_closed_request', async () => {
    const down = await mockProvider(503);
    const g = await startGateway(
      { mock: down },
      { RETRY_MAX: '2', RETRY_BASE_MS: '5000', RETRY_CAP_MS: '5000' },
    );
    const controller = new AbortController();
    // Retry-After forces a 5 s wait, so the gateway is certainly sleeping when we hang up.
    const { id, res } = chat(g, {}, { 'x-mock-retry-after': '5' }, controller.signal);
    const settled = res.catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 400));
    controller.abort();
    await settled;
    const row = await usageFor(g, id);
    expect(row).toMatchObject({ client_aborted: true, error_code: 'client_closed_request' });
    expect(down.stats?.requests).toBe(1);
  });
});

describe('streaming and fallback', () => {
  const streamBody = { stream: true };

  it('a stream that fails before the first byte falls back to the next provider', async () => {
    const down = await mockProvider(503);
    const up = await mockProvider();
    const g = await startGateway({ mock: down, mockb: up });
    const { id, res } = chat(g, streamBody);
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mockb');
    const text = await response.text();
    expect(text).toContain('data: [DONE]');
    expect(text).not.toContain('upstream_stream_error');
    expect(await usageFor(g, id)).toMatchObject({ attempts: 2, fallback: true, status: 200 });
  });

  it('a 200 stream that ends without any event also falls back', async () => {
    const empty = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
    });
    const emptyUrl = await listen(empty);
    const up = await mockProvider();
    const g = await startGateway({
      mock: { url: emptyUrl, close: () => Promise.resolve() },
      mockb: up,
    });
    const { id, res } = chat(g, streamBody);
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mockb');
    await response.text();
    expect(await usageFor(g, id)).toMatchObject({ attempts: 2, fallback: true });
  });

  it('a stream that sends only a role chunk and then ends falls back', async () => {
    const roleOnly = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n');
    });
    const url = await listen(roleOnly);
    const up = await mockProvider();
    const g = await startGateway({ mock: { url, close: () => Promise.resolve() }, mockb: up });
    const { id, res } = chat(g, streamBody);
    const response = await res;
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mockb');
    const body = await response.text();
    expect(body).toContain('data: [DONE]');
    expect(body.match(/"role":"assistant"/g)).toHaveLength(1);
    expect(await usageFor(g, id)).toMatchObject({ attempts: 2, fallback: true, provider: 'mockb' });
  });

  it('a stream that fails after the first byte is not retried or failed over', async () => {
    const first = await mockProvider();
    const second = await mockProvider();
    const g = await startGateway({ mock: first, mockb: second });
    const { id, res } = chat(g, streamBody, { 'x-mock-fail-after-chunks': '2' });
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mock');
    const text = await response.text();
    expect(text).toContain('upstream_stream_error');
    expect(text).not.toContain('[DONE]');
    expect(second.stats?.requests).toBe(0);
    expect(first.stats?.requests).toBe(1);
    expect(await usageFor(g, id)).toMatchObject({
      attempts: 1,
      fallback: false,
      error_code: 'upstream_stream_error',
    });
  });
});

describe('aliases through the gateway', () => {
  it('gk/cheap routes to the cheapest provider and records the alias as the route', async () => {
    const a = await mockProvider();
    const b = await mockProvider();
    // mock-small is priced the same on both mock providers, so order is the catalogue order.
    const g = await startGateway({ mock: a, mockb: b });
    const { id, res } = chat(g, { model: 'gk/cheap' });
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-model')).toBe('mock/mock-small');
    expect(await usageFor(g, id)).toMatchObject({ route: 'gk/cheap', model: 'mock-small' });
  });
});

describe('embeddings', () => {
  interface Captured {
    body: Record<string, unknown>;
    path: string;
    auth: string | undefined;
  }

  async function fakeGemini(): Promise<{ url: string; seen: Captured[] }> {
    const seen: Captured[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seen.push({ body, path: req.url ?? '', auth: req.headers.authorization });
        const payload = JSON.stringify({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
          model: body['model'],
          usage: { prompt_tokens: 7, total_tokens: 7 },
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(payload);
      });
    });
    return { url: await listen(server), seen };
  }

  it('returns an OpenAI embeddings body and records usage with zero output tokens', async () => {
    const up = await mockProvider();
    const g = await startGateway({ mock: up });
    const { id, res } = request(g, '/v1/embeddings', {
      model: 'mock/mock-embed',
      input: ['hello', 'world'],
    });
    const response = await res;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gatekeeper-provider')).toBe('mock');
    expect(response.headers.get('x-gatekeeper-model')).toBe('mock/mock-embed');
    const json = (await response.json()) as {
      object: string;
      data: { embedding: number[] }[];
      model: string;
    };
    expect(json.object).toBe('list');
    expect(json.data).toHaveLength(2);
    expect(json.data[0]?.embedding).toHaveLength(768);
    expect(json.model).toBe('mock-embed');
    const row = await usageFor(g, id);
    expect(row).toMatchObject({
      provider: 'mock',
      route: 'mock/mock-embed',
      status: 200,
      attempts: 1,
      output_tokens: 0,
    });
    expect(row.input_tokens).toBeGreaterThan(0);
  });

  it('rejects a chat model with 400 and an unknown model with 404', async () => {
    const up = await mockProvider();
    const g = await startGateway({ mock: up });
    const chatModel = request(g, '/v1/embeddings', { model: 'mock/mock-small', input: 'x' });
    const r400 = await chatModel.res;
    expect(r400.status).toBe(400);
    expect(((await r400.json()) as { error: { code: string } }).error.code).toBe(
      'model_not_embedding',
    );
    const unknown = await request(g, '/v1/embeddings', { model: 'nope/embed', input: 'x' }).res;
    expect(unknown.status).toBe(404);
    expect(up.stats?.requests).toBe(0);
  });

  it('rejects an embedding model on the chat endpoint with 400', async () => {
    const up = await mockProvider();
    const g = await startGateway({ mock: up });
    const response = await chat(g, { model: 'mock/mock-embed' }).res;
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'model_not_chat',
    );
  });

  it('sends Gemini 768 dimensions by default and keeps an explicit value', async () => {
    const gemini = await fakeGemini();
    const g = await startGateway({ gemini: gemini.url });
    const model = 'gemini/gemini-embedding-001';

    const plain = await request(g, '/v1/embeddings', { model, input: 'hello' }).res;
    expect(plain.status).toBe(200);
    expect(gemini.seen[0]?.body).toMatchObject({
      model: 'gemini-embedding-001',
      input: 'hello',
      dimensions: 768,
    });
    expect(gemini.seen[0]?.auth).toBe('Bearer test-key');

    await request(g, '/v1/embeddings', { model, input: 'hello', dimensions: 256 }).res;
    expect(gemini.seen[1]?.body['dimensions']).toBe(256);
  });

  it('an open breaker answers 503 all_providers_unavailable instead of calling the provider', async () => {
    const down = await mockProvider(503);
    const g = await startGateway({ mock: down }, { BREAKER_FAILURES: '1' });
    const body = { model: 'mock/mock-embed', input: 'x' };
    expect((await request(g, '/v1/embeddings', body).res).status).toBe(502);
    const second = await request(g, '/v1/embeddings', body).res;
    expect(second.status).toBe(503);
    expect(down.stats?.requests).toBe(1);
  });
});
