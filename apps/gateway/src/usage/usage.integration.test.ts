import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockServer } from '../../../mock-provider/src/server.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createDatabase } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { createPool } from '../db/pool.ts';
import { createTenant, createKey, DomainError } from '../db/repo.ts';
import { createTestDatabase } from '../db/test-db.ts';
import type { TestDatabase } from '../db/test-db.ts';
import { findMissingPrices } from '../pricing/prices.ts';
import { insertPrice, loadPriceRows } from '../pricing/repo.ts';
import { TEST_DATABASE_URL } from '../test-support.ts';
import { recordUsage } from '../usage.ts';
import { insertUsageRows } from './insert.ts';

const silent = { error() {}, info() {}, warn() {} };

let testDb: TestDatabase;
let mock: Server;
let mockUrl: string;
let apiKey: string;
let tenantId: string;
let keyId: string;
let seq = 0;

interface Running {
  app: FastifyInstance;
  base: string;
  db: ReturnType<typeof createDatabase>;
}
const running: Running[] = [];

async function startGateway(env: Record<string, string> = {}, ownPool = false): Promise<Running> {
  const pool = ownPool
    ? createPool({
        databaseUrl: testDb.url,
        databasePoolMax: 3,
        databaseStatementTimeoutMs: 10_000,
      })
    : testDb.pool;
  const db = createDatabase(pool, silent);
  if (!ownPool) {
    // The shared test pool outlives each app: only the writer and price book are per-app.
    db.close = async () => {
      db.priceBook.stop();
      await db.usageWriter.shutdown();
    };
  }
  await db.priceBook.load();
  const app = buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      MOCK_BASE_URL: `${mockUrl}/v1`,
      RETRY_MAX: '0',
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
  const r = { app, base, db };
  running.push(r);
  return r;
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await migrate(testDb.pool);
  const tenant = await createTenant(testDb.pool, {
    name: 'usage-it',
    plan: 'internal',
    monthlyBudgetMicros: 1_000_000_000,
  });
  tenantId = tenant.id;
  const created = await createKey(testDb.pool, { tenantId, rpm: 600, burst: 60 });
  apiKey = created.key;
  keyId = created.info.id;
  const { server } = createMockServer({
    models: ['mock-small', 'mock-large'],
    latencyMs: 0,
    chunkDelayMs: 0,
  });
  mock = server;
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all(running.map((r) => r.app.close().catch(() => undefined)));
  mock?.closeAllConnections();
  await new Promise<void>((resolve) => (mock ? mock.close(() => resolve()) : resolve()));
  await testDb?.drop();
});

interface UsageDbRow {
  ts: Date;
  row_uid: string;
  request_id: string;
  tenant_id: string;
  key_id: string;
  provider: string | null;
  model: string | null;
  route: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  usage_estimated: boolean;
  cost_micros: string;
  ttft_ms: number | null;
  latency_ms: number;
  overhead_ms: number | null;
  status: number;
  cache: string | null;
  fallback: boolean;
  attempts: number;
  client_aborted: boolean;
  error_code: string | null;
}

/** Waits for the request's usage row, then confirms exactly one exists. */
async function usageFor(r: Running, requestId: string): Promise<UsageDbRow> {
  const query = async (): Promise<UsageDbRow[]> => {
    await r.db.usageWriter.flush();
    return (
      await testDb.pool.query<UsageDbRow>('SELECT * FROM usage WHERE request_id = $1', [requestId])
    ).rows;
  };
  const deadline = Date.now() + 4000;
  let rows = await query();
  while (rows.length === 0 && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 25));
    rows = await query();
  }
  await new Promise((res) => setTimeout(res, 50));
  rows = await query();
  expect(rows).toHaveLength(1);
  return rows[0] as UsageDbRow;
}

function post(
  r: Running,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): { id: string; res: Promise<Response> } {
  const id = `it-${++seq}-${Date.now()}`;
  return {
    id,
    res: fetch(`${r.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'x-request-id': id,
        ...headers,
      },
      body: JSON.stringify({
        model: 'mock/mock-small',
        messages: [{ role: 'user', content: 'hello there gateway' }],
        ...body,
      }),
      signal,
    }),
  };
}

describe('migration 0002', () => {
  it('seeds the list prices (0002 + 0004), and every default catalogue model is priced', async () => {
    const rows = await loadPriceRows(testDb.pool);
    expect([...new Set(rows.map((r) => `${r.provider}/${r.model}`))].sort()).toEqual([
      'anthropic/claude-haiku-5-5',
      'anthropic/claude-sonnet-5-6',
      'gemini/gemini-3.1-flash-lite',
      'gemini/gemini-3.8-flash',
      'gemini/gemini-embedding-001',
      'groq/openai/gpt-oss-120b',
      'groq/openai/gpt-oss-20b',
      'mock/mock-embed',
      'mock/mock-large',
      'mock/mock-small',
      'mockb/mock-large',
      'mockb/mock-small',
      'ollama/llama3.2',
      'ollama/nomic-embed-text',
    ]);
    const small = rows.find((r) => r.provider === 'mock' && r.model === 'mock-small');
    expect(small?.inputMicrosPerMtok).toBe(1_000_000n);
    expect(small?.cachedInputMicrosPerMtok).toBe(500_000n);
    expect(small?.effectiveFrom.toISOString()).toBe('2026-01-01T00:00:00.000Z');

    const r = await startGateway();
    expect(
      findMissingPrices(
        [
          { provider: 'mock', id: 'mock/mock-small' },
          { provider: 'groq', id: 'groq/unknown/model' },
        ],
        r.db.priceBook,
        new Date(),
      ),
    ).toEqual(['groq/unknown/model']);
  });
});

describe('usage rows end to end', () => {
  let r: Running;
  beforeAll(async () => {
    r = await startGateway({ UPSTREAM_HEADERS_TIMEOUT_MS: '300' });
  });

  it('non-stream: provider-reported tokens and the exact mock-small cost', async () => {
    const { id, res } = post(r, {});
    const response = await res;
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    const row = await usageFor(r, id);
    const { prompt_tokens: p, completion_tokens: c } = json.usage;
    expect(row).toMatchObject({
      tenant_id: tenantId,
      key_id: keyId,
      provider: 'mock',
      model: 'mock-small',
      route: 'mock/mock-small',
      input_tokens: p,
      output_tokens: c,
      cached_input_tokens: null,
      usage_estimated: false,
      status: 200,
      cache: 'bypass',
      fallback: false,
      attempts: 1,
      client_aborted: false,
      error_code: null,
    });
    // $1 per Mtok in, $2 per Mtok out: micros = p + 2c exactly.
    expect(Number(row.cost_micros)).toBe(p + 2 * c);
    expect(Number(row.cost_micros)).toBeGreaterThan(0);
    expect(row.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it('stream: one row with tokens and cost', async () => {
    const { id, res } = post(r, { stream: true, stream_options: { include_usage: true } });
    const text = await (await res).text();
    const usageChunk = text
      .split('\n\n')
      .map((b) => b.replace(/^data: /, ''))
      .filter((d) => d.startsWith('{') && d.includes('"usage":{'))
      .map((d) => JSON.parse(d) as { usage: { prompt_tokens: number; completion_tokens: number } })
      .at(-1);
    expect(usageChunk).toBeDefined();
    const { prompt_tokens: p, completion_tokens: c } = usageChunk?.usage ?? {
      prompt_tokens: -1,
      completion_tokens: -1,
    };
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      input_tokens: p,
      output_tokens: c,
      usage_estimated: false,
      status: 200,
      error_code: null,
      client_aborted: false,
    });
    expect(Number(row.cost_micros)).toBe(p + 2 * c);
    expect(row.ttft_ms).not.toBeNull();
  });

  it('400 validation error: provider null, cost 0', async () => {
    const { id, res } = post(r, { messages: undefined });
    expect((await res).status).toBe(400);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      provider: null,
      model: null,
      route: 'mock/mock-small',
      input_tokens: null,
      status: 400,
      error_code: 'invalid_request_body',
      usage_estimated: false,
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('unknown model 404 writes a row', async () => {
    const { id, res } = post(r, { model: 'nope/model' });
    expect((await res).status).toBe(404);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      provider: null,
      model: null,
      route: 'nope/model',
      status: 404,
      error_code: 'model_not_found',
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('upstream 5xx before any output: tokens null, cost 0', async () => {
    const { id, res } = post(r, {}, { 'x-mock-status': '500' });
    expect((await res).status).toBe(502);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      provider: 'mock',
      model: 'mock-small',
      input_tokens: null,
      output_tokens: null,
      usage_estimated: false,
      status: 502,
      error_code: 'upstream_error',
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('upstream timeout before the response: tokens null, cost 0', async () => {
    const { id, res } = post(r, {}, { 'x-mock-hang': 'true' });
    expect((await res).status).toBe(504);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      status: 504,
      error_code: 'upstream_timeout',
      input_tokens: null,
      usage_estimated: false,
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('client abort mid-stream: estimated tokens and a cost', async () => {
    const controller = new AbortController();
    const { id, res } = post(
      r,
      { stream: true },
      { 'x-mock-chunks': '200', 'x-mock-chunk-delay-ms': '20' },
      controller.signal,
    );
    const response = await res;
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let seen = '';
    while (!/"content":"[^"]/.test(seen)) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    controller.abort();
    await reader.read().catch(() => undefined);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      client_aborted: true,
      usage_estimated: true,
      status: 200,
      error_code: 'client_closed_request',
    });
    expect(row.input_tokens).toBeGreaterThan(0);
    expect(row.output_tokens).toBeGreaterThan(0);
    expect(Number(row.cost_micros)).toBeGreaterThan(0);
  });

  it('mid-stream upstream failure: committed 200, estimated tokens', async () => {
    const { id, res } = post(r, { stream: true }, { 'x-mock-fail-after-chunks': '2' });
    await (await res).text();
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      status: 200,
      usage_estimated: true,
      error_code: 'upstream_stream_error',
      client_aborted: false,
    });
    expect(row.output_tokens).toBeGreaterThan(0);
  });

  it('a stream that ends without a usage chunk is estimated', async () => {
    const { id, res } = post(r, { stream: true }, { 'x-mock-omit-usage': '1' });
    await (await res).text();
    const row = await usageFor(r, id);
    expect(row).toMatchObject({ status: 200, usage_estimated: true, error_code: null });
    expect(row.output_tokens).toBeGreaterThan(0);
  });

  it('lands in the monthly partition and ignores a retry of the same row (row_uid, ts)', async () => {
    const { id, res } = post(r, {});
    await (await res).text();
    const row = await usageFor(r, id);
    const d = row.ts;
    const partition = `usage_y${d.getUTCFullYear()}m${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const where = await testDb.pool.query<{ part: string }>(
      'SELECT tableoid::regclass::text AS part FROM usage WHERE request_id = $1',
      [id],
    );
    expect(where.rows[0]?.part).toBe(partition);

    const again = {
      ts: row.ts,
      row_uid: row.row_uid,
      request_id: id,
      tenant_id: tenantId,
      key_id: keyId,
      provider: null,
      model: null,
      route: null,
      input_tokens: null,
      output_tokens: null,
      cached_input_tokens: null,
      usage_estimated: false,
      cost_micros: 0n,
      ttft_ms: null,
      latency_ms: 1,
      overhead_ms: null,
      status: 200,
      cache: null,
      fallback: false,
      attempts: 1,
      client_aborted: false,
      error_code: null,
    } as const;
    await insertUsageRows(testDb.pool, [again]);
    await insertUsageRows(testDb.pool, [
      again,
      { ...again, row_uid: randomUUID(), request_id: `${id}-2` },
    ]);
    const count = await testDb.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM usage WHERE request_id = ANY($1)',
      [[id, `${id}-2`]],
    );
    expect(Number(count.rows[0]?.n)).toBe(2);
  });

  it('a hostile model string is cleaned before it reaches the table', async () => {
    const { id, res } = post(r, { model: `bad\u0000${'x'.repeat(500)}` });
    expect((await res).status).toBe(404);
    const row = await usageFor(r, id);
    expect(row.route).toBe(`bad${'x'.repeat(253)}`);
  });
});

describe('shutdown ordering', () => {
  it('an in-flight stream finishes and its row is flushed before the pool closes', async () => {
    const r = await startGateway({}, true);
    const { id, res } = post(
      r,
      { stream: true, stream_options: { include_usage: true } },
      { 'x-mock-chunks': '15', 'x-mock-chunk-delay-ms': '30' },
    );
    const response = await res;
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const closing = r.app.close();
    let text = '';
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    await closing;
    expect(text).toContain('[DONE]');
    const rows = await testDb.pool.query<UsageDbRow>('SELECT * FROM usage WHERE request_id = $1', [
      id,
    ]);
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]).toMatchObject({
      status: 200,
      client_aborted: false,
      usage_estimated: false,
    });
    expect(Number(rows.rows[0]?.cost_micros)).toBeGreaterThan(0);
  });
});

describe('review fixes', () => {
  let r: Running;
  beforeAll(async () => {
    r = await startGateway({ BODY_LIMIT_BYTES: '1024' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const rawPost = (id: string, body: string, contentType = 'application/json'): Promise<Response> =>
    fetch(`${r.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        authorization: `Bearer ${apiKey}`,
        'x-request-id': id,
      },
      body,
    });

  it('two requests that reuse one x-request-id both get a row', async () => {
    const id = `dup-${Date.now()}`;
    const headers = { 'x-request-id': id };
    const [a, b] = await Promise.all([post(r, {}, headers).res, post(r, {}, headers).res]);
    expect([a.status, b.status]).toEqual([200, 200]);
    await Promise.all([a.text(), b.text()]);
    await new Promise((res) => setTimeout(res, 100));
    await r.db.usageWriter.flush();
    const rows = await testDb.pool.query<{ row_uid: string }>(
      'SELECT row_uid FROM usage WHERE request_id = $1',
      [id],
    );
    expect(rows.rowCount).toBe(2);
    expect(new Set(rows.rows.map((x) => x.row_uid)).size).toBe(2);
  });

  it('malformed JSON after auth writes one invalid_json row', async () => {
    const id = `badjson-${Date.now()}`;
    expect((await rawPost(id, '{not json')).status).toBe(400);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      tenant_id: tenantId,
      key_id: keyId,
      provider: null,
      status: 400,
      error_code: 'invalid_json',
      usage_estimated: false,
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('an oversized body (413) and a wrong content type (415) each write one row', async () => {
    const big = `bigbody-${Date.now()}`;
    expect((await rawPost(big, JSON.stringify({ pad: 'x'.repeat(4096) }))).status).toBe(413);
    expect(await usageFor(r, big)).toMatchObject({
      status: 413,
      error_code: 'request_too_large',
    });
    const media = `media-${Date.now()}`;
    expect((await rawPost(media, '<x/>', 'application/xml')).status).toBe(415);
    expect(await usageFor(r, media)).toMatchObject({
      status: 415,
      error_code: 'unsupported_media_type',
    });
  });

  it('a role-only stream that then fails is a pre-commit failure: 502, tokens null, cost 0', async () => {
    const { id, res } = post(r, { stream: true }, { 'x-mock-fail-after-chunks': '0' });
    expect((await res).status).toBe(502);
    const row = await usageFor(r, id);
    expect(row).toMatchObject({
      status: 502,
      usage_estimated: false,
      input_tokens: null,
      output_tokens: null,
      error_code: 'upstream_error',
    });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('keeps a cost above 2^53 exact, and clamps one above the bigint range', async () => {
    const log = { info() {}, warn() {}, error() {} } as unknown as Parameters<
      typeof recordUsage
    >[0]['log'];
    const prices = (rate: bigint) => ({
      lookup: () => ({
        provider: 'mock',
        model: 'mock-small',
        inputMicrosPerMtok: rate,
        outputMicrosPerMtok: 0n,
        cachedInputMicrosPerMtok: rate,
        effectiveFrom: new Date(0),
      }),
    });
    // A separate tenant: these absurd costs would otherwise exhaust the shared tenant's budget.
    const bigTenant = await createTenant(testDb.pool, {
      name: 'usage-it-bigcost',
      plan: 'internal',
      monthlyBudgetMicros: 1,
    });
    const bigKey = await createKey(testDb.pool, { tenantId: bigTenant.id, rpm: 6, burst: 1 });
    const record = (n: number) => ({
      ts: new Date(),
      row_uid: randomUUID(),
      request_id: `bigcost-${n}-${Date.now()}`,
      tenant_id: bigTenant.id,
      key_id: bigKey.info.id,
      provider: 'mock',
      model: 'mock/mock-small',
      upstream_model: 'mock-small',
      route: 'mock/mock-small',
      stream: false,
      status: 'ok' as const,
      http_status: 200,
      input_tokens: 1_100_000,
      output_tokens: 0,
      cached_input_tokens: null,
      usage_estimated: false,
      ttft_ms: null,
      latency_ms: 1,
      upstream_ms: 1,
      downstream_wait_ms: 0,
      overhead_ms: 0,
      client_aborted: false,
      error_code: null,
      attempts: 1,
      fallback: false,
      cache: null,
    });
    const exact = record(1);
    const clamped = record(2);
    recordUsage({ log, writer: r.db.usageWriter, prices: prices(9_000_000_000_000_000n) }, exact);
    recordUsage({ log, writer: r.db.usageWriter, prices: prices(10n ** 30n) }, clamped);
    await r.db.usageWriter.flush();
    const rows = await testDb.pool.query<{ request_id: string; cost_micros: string }>(
      'SELECT request_id, cost_micros FROM usage WHERE request_id = ANY($1)',
      [[exact.request_id, clamped.request_id]],
    );
    const cost = (id: string): string | undefined =>
      rows.rows.find((x) => x.request_id === id)?.cost_micros;
    expect(cost(exact.request_id)).toBe('9900000000000000');
    expect(cost(clamped.request_id)).toBe('9223372036854775807');
  });

  it('shutdown records a stream whose upstream cancellation is still pending', async () => {
    const own = await startGateway({}, true);
    const realFetch = globalThis.fetch;
    let releaseCancel: () => void = () => undefined;
    const cancelHeld = new Promise<void>((resolve) => (releaseCancel = resolve));
    let cancelCalled = false;
    const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      if (!String(input).startsWith(mockUrl)) return realFetch(input, init);
      const encoder = new TextEncoder();
      const base = { id: 'c', object: 'chat.completion.chunk', model: 'mock-small' };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const frames = [
            sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant' } }] }),
            sse({ ...base, choices: [{ index: 0, delta: { content: 'hi there' } }] }),
            sse({
              ...base,
              choices: [],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            }),
            'data: [DONE]\n\n',
          ];
          for (const f of frames) controller.enqueue(encoder.encode(f));
          // Left open on purpose: cancelling an open stream is what the gateway awaits.
        },
        cancel() {
          cancelCalled = true;
          return cancelHeld;
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    });
    const { id, res } = post(own, { stream: true, stream_options: { include_usage: true } });
    const text = await (await res).text();
    expect(text).toContain('[DONE]');
    const deadline = Date.now() + 3000;
    while (!cancelCalled && Date.now() < deadline) await new Promise((x) => setTimeout(x, 10));
    expect(cancelCalled).toBe(true);

    const closing = own.app.close();
    await new Promise((x) => setTimeout(x, 50));
    releaseCancel();
    await closing;

    const rows = await testDb.pool.query<UsageDbRow>('SELECT * FROM usage WHERE request_id = $1', [
      id,
    ]);
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]).toMatchObject({ input_tokens: 3, output_tokens: 2, status: 200 });
    expect(own.db.usageWriter.stats()).toMatchObject({ dropped: 0, queued: 0 });
  });
});

describe('migration 0003', () => {
  it('replaces unique (request_id, ts) with (row_uid, ts) on the parent and every partition', async () => {
    const parent = await testDb.pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'usage'::regclass AND contype = 'u' ORDER BY conname`,
    );
    expect(parent.rows.map((x) => x.conname)).toEqual(['usage_row_uid_ts_key']);

    // Partitions created after 0003 attach with the new unique index.
    await testDb.pool.query('SELECT gk_ensure_usage_partitions(6)');
    const partitions = await testDb.pool.query<{ child: string; indexdef: string }>(
      `SELECT c.relname AS child, i.indexdef
         FROM pg_inherits h
         JOIN pg_class c ON c.oid = h.inhrelid
         JOIN pg_indexes i ON i.tablename = c.relname
        WHERE h.inhparent = 'usage'::regclass AND i.indexdef LIKE '%UNIQUE%(row_uid, ts)%'`,
    );
    const all = await testDb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_inherits WHERE inhparent = 'usage'::regclass`,
    );
    expect(partitions.rowCount).toBe(Number(all.rows[0]?.n));
    expect(partitions.rows.some((x) => x.child === 'usage_default')).toBe(true);
  });

  it('rejects a model_prices.effective_from with sub-millisecond precision', async () => {
    const insert = (when: string): Promise<unknown> =>
      testDb.pool.query(
        `INSERT INTO model_prices (provider, model, input_micros_per_mtok, output_micros_per_mtok,
           cached_input_micros_per_mtok, effective_from)
         VALUES ('mock', 'ms-check', 1, 1, 1, $1::timestamptz)`,
        [when],
      );
    await expect(insert('2026-05-01T00:00:00.123456Z')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('2026-05-01T00:00:00.123Z')).resolves.toBeDefined();
  });
});

describe('price:set', () => {
  it('adds a dated row, keeps history, and the price book picks it up on refresh', async () => {
    const r = await startGateway();
    const base = {
      provider: 'mock',
      model: 'mock-priced',
      inputMicrosPerMtok: 1n,
      outputMicrosPerMtok: 2n,
      cachedInputMicrosPerMtok: 1n,
    };
    await insertPrice(testDb.pool, { ...base, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    await r.db.priceBook.load();
    expect(r.db.priceBook.lookup('mock', 'mock-priced', new Date())?.inputMicrosPerMtok).toBe(1n);

    await insertPrice(testDb.pool, {
      ...base,
      inputMicrosPerMtok: 9n,
      effectiveFrom: new Date('2026-06-01T00:00:00Z'),
    });
    // Not visible until a refresh...
    expect(r.db.priceBook.lookup('mock', 'mock-priced', new Date())?.inputMicrosPerMtok).toBe(1n);
    await r.db.priceBook.load();
    expect(r.db.priceBook.lookup('mock', 'mock-priced', new Date())?.inputMicrosPerMtok).toBe(9n);
    // ...and history still answers for earlier dates.
    expect(
      r.db.priceBook.lookup('mock', 'mock-priced', new Date('2026-03-01T00:00:00Z'))
        ?.inputMicrosPerMtok,
    ).toBe(1n);

    await expect(
      insertPrice(testDb.pool, { ...base, effectiveFrom: new Date('2026-06-01T00:00:00Z') }),
    ).rejects.toBeInstanceOf(DomainError);
  });
});
