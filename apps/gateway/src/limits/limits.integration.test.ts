import type { Server } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { monthOf, spendKey } from '@gatekeeper/ratelimit';
import { createMockServer } from '../../../mock-provider/src/server.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createDatabase } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { createKey, createTenant } from '../db/repo.ts';
import { createTestDatabase } from '../db/test-db.ts';
import type { TestDatabase } from '../db/test-db.ts';
import { TEST_DATABASE_URL } from '../test-support.ts';
import { createLimits } from './limits.ts';

const silent = { error() {}, info() {}, warn() {} };
const REDIS_URL = 'redis://127.0.0.1:16379/15';
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:1';

let testDb: TestDatabase;
let mock: Server;
let mockUrl: string;
let redis: Redis;
let seq = 0;
const month = monthOf(new Date());
const spendKeysToClean: string[] = [];

interface Running {
  app: FastifyInstance;
  base: string;
  db: ReturnType<typeof createDatabase>;
}
const running: Running[] = [];

async function startGateway(env: Record<string, string> = {}): Promise<Running> {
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

interface Tenant {
  tenantId: string;
  keyId: string;
  apiKey: string;
}

async function makeTenant(budgetMicros: number, rpm: number, burst: number): Promise<Tenant> {
  const tenant = await createTenant(testDb.pool, {
    name: `limits-it-${++seq}`,
    plan: 'internal',
    monthlyBudgetMicros: budgetMicros,
  });
  const created = await createKey(testDb.pool, { tenantId: tenant.id, rpm, burst });
  spendKeysToClean.push(spendKey(tenant.id, month));
  return { tenantId: tenant.id, keyId: created.info.id, apiKey: created.key };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await migrate(testDb.pool);
  redis = new Redis(REDIS_URL);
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
  if (spendKeysToClean.length > 0) await redis?.del(...spendKeysToClean);
  redis?.disconnect();
  await testDb?.drop();
});

function post(
  r: Running,
  t: Tenant,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): { id: string; res: Promise<Response> } {
  const id = `lim-${++seq}-${Date.now()}`;
  return {
    id,
    res: fetch(`${r.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${t.apiKey}`,
        'x-request-id': id,
        ...headers,
      },
      body: JSON.stringify({
        model: 'mock/mock-small',
        messages: [{ role: 'user', content: 'hello there gateway' }],
        max_tokens: 20,
        ...body,
      }),
      signal,
    }),
  };
}

interface UsageRow {
  cost_micros: string;
  status: number;
  error_code: string | null;
}

async function usageFor(r: Running, requestId: string): Promise<UsageRow> {
  const deadline = Date.now() + 4000;
  for (;;) {
    await r.db.usageWriter.flush();
    const { rows } = await testDb.pool.query<UsageRow>(
      'SELECT cost_micros, status, error_code FROM usage WHERE request_id = $1',
      [requestId],
    );
    if (rows[0]) return rows[0];
    if (Date.now() > deadline) throw new Error(`no usage row for ${requestId}`);
    await new Promise((res) => setTimeout(res, 25));
  }
}

async function spendOf(t: Tenant): Promise<bigint | null> {
  const v = await redis.get(spendKey(t.tenantId, month));
  return v === null ? null : BigInt(v);
}

/** Settlement is fire-and-forget after the usage row, so poll until the spend matches. */
async function waitForSpend(t: Tenant, expected: bigint): Promise<void> {
  const deadline = Date.now() + 4000;
  while ((await spendOf(t)) !== expected && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 25));
  }
  expect(await spendOf(t)).toBe(expected);
}

describe('rate limits with Redis', () => {
  let r: Running;
  beforeAll(async () => {
    r = await startGateway({ REDIS_URL, UPSTREAM_HEADERS_TIMEOUT_MS: '300' });
  });

  it('reports redis ok on /readyz', async () => {
    const body = (await (await fetch(`${r.base}/readyz`)).json()) as { redis: string };
    expect(body.redis).toBe('ok');
  });

  it('success carries x-ratelimit-* headers (non-stream and stream)', async () => {
    const t = await makeTenant(1_000_000_000, 600, 60);
    const plain = await post(r, t).res;
    expect(plain.status).toBe(200);
    expect(plain.headers.get('x-ratelimit-limit-requests')).toBe('600');
    expect(Number(plain.headers.get('x-ratelimit-remaining-requests'))).toBeLessThan(60);
    expect(plain.headers.get('x-ratelimit-reset-requests')).toMatch(/^\d+(\.\d+)?s$/);
    await plain.text();

    const streamed = await post(r, t, { stream: true }).res;
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get('x-ratelimit-limit-requests')).toBe('600');
    expect(streamed.headers.get('x-ratelimit-remaining-requests')).not.toBeNull();
    await streamed.text();
  });

  it('burst exhaustion returns 429 with the full header set and a usage row', async () => {
    const t = await makeTenant(1_000_000_000, 6, 2);
    expect((await post(r, t).res).status).toBe(200);
    expect((await post(r, t).res).status).toBe(200);
    const { id, res } = post(r, t);
    const denied = await res;
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(denied.headers.get('x-ratelimit-limit-requests')).toBe('6');
    expect(denied.headers.get('x-ratelimit-remaining-requests')).toBe('0');
    expect(denied.headers.get('x-ratelimit-reset-requests')).toMatch(/s$/);
    const json = (await denied.json()) as { error: { type: string; code: string } };
    expect(json.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_exceeded' });
    const row = await usageFor(r, id);
    expect(row).toMatchObject({ status: 429, error_code: 'rate_limit_exceeded' });
    expect(Number(row.cost_micros)).toBe(0);
  });

  it('budget exhaustion returns 429 budget_exceeded and reserves nothing', async () => {
    const t = await makeTenant(1, 600, 60);
    const denied = await post(r, t).res;
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const json = (await denied.json()) as { error: { type: string; code: string } };
    expect(json.error).toMatchObject({ type: 'insufficient_quota', code: 'budget_exceeded' });
    expect(await spendOf(t)).toBe(0n);
  });

  it('settles spend to the usage row cost after a success', async () => {
    const t = await makeTenant(1_000_000_000, 600, 60);
    const { id, res } = post(r, t);
    expect((await res).status).toBe(200);
    const row = await usageFor(r, id);
    expect(Number(row.cost_micros)).toBeGreaterThan(0);
    await waitForSpend(t, BigInt(row.cost_micros));
  });

  it('releases the reservation after a failed upstream call', async () => {
    const t = await makeTenant(1_000_000_000, 600, 60);
    const { id, res } = post(r, t, {}, { 'x-mock-status': '500' });
    expect((await res).status).toBe(502);
    await usageFor(r, id);
    await waitForSpend(t, 0n);
  });

  it('settles to the actual cost after a client abort', async () => {
    const t = await makeTenant(1_000_000_000, 600, 60);
    const controller = new AbortController();
    const { id, res } = post(
      r,
      t,
      { stream: true, max_tokens: 500 },
      { 'x-mock-chunks': '200', 'x-mock-chunk-delay-ms': '20' },
      controller.signal,
    );
    const reader = ((await res).body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    controller.abort();
    await reader.read().catch(() => undefined);
    const row = await usageFor(r, id);
    await waitForSpend(t, BigInt(row.cost_micros));
  });

  it('rebuilds a missing spend counter from Postgres usage', async () => {
    const t = await makeTenant(1_000_000_000, 600, 60);
    const first = post(r, t);
    expect((await first.res).status).toBe(200);
    const row = await usageFor(r, first.id);
    const cost1 = BigInt(row.cost_micros);
    await waitForSpend(t, cost1);
    await redis.del(spendKey(t.tenantId, month));

    const second = post(r, t);
    expect((await second.res).status).toBe(200);
    const row2 = await usageFor(r, second.id);
    await waitForSpend(t, cost1 + BigInt(row2.cost_micros));
  });
});

describe('recovery', () => {
  it('replays queued deltas before admission returns to Redis', async () => {
    // Reserve a free port with nothing listening, so Redis is "down" first and "up" later.
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const tenantId = (await makeTenant(1_000_000_000, 600, 60)).tenantId;
    const key = spendKey(tenantId, month);
    await redis.set(key, '100');
    const limits = createLimits({
      redisUrl: `redis://127.0.0.1:${port}/15`,
      redisCommandTimeoutMs: 200,
      replicas: 1,
      log: silent,
    });
    const sockets: Socket[] = [];
    const proxy = createNetServer((client) => {
      const upstream = connect(16379, '127.0.0.1');
      sockets.push(client, upstream);
      client.pipe(upstream).pipe(client);
      client.on('error', () => undefined);
      upstream.on('error', () => undefined);
    });
    try {
      await limits.ready();
      expect(limits.state()).toBe('degraded');
      const decision = await limits.admit({
        tenantId,
        keyId: 'k-recovery',
        rpm: 600,
        burst: 60,
        budgetMicros: 1_000_000_000n,
        reserveMicros: 10n,
        at: new Date(),
      });
      expect(decision.allowed).toBe(true);
      if (!decision.allowed) return;
      limits.settle(decision.reservation, 7n);
      await vi.waitFor(() => expect(limits.snapshot().queuedDeltas).toBe(1));
      expect(await redis.get(key)).toBe('100');

      await new Promise<void>((resolve) => proxy.listen(port, '127.0.0.1', resolve));
      // The replica is healthy again only once the queued delta has been applied.
      await vi.waitFor(() => expect(limits.state()).toBe('ok'), { timeout: 8000 });
      expect(limits.snapshot().queuedDeltas).toBe(0);
      expect(await redis.get(key)).toBe('107');
    } finally {
      await limits.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

describe('local and degraded modes', () => {
  it('without REDIS_URL: local mode serves requests and /readyz says disabled', async () => {
    const r = await startGateway();
    const t = await makeTenant(1_000_000_000, 600, 60);
    const res = await post(r, t).res;
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ratelimit-limit-requests')).toBe('600');
    const ready = await fetch(`${r.base}/readyz`);
    expect(ready.status).toBe(200);
    expect(((await ready.json()) as { redis: string }).redis).toBe('disabled');
  });

  it('local mode enforces the burst', async () => {
    const r = await startGateway();
    const t = await makeTenant(1_000_000_000, 6, 1);
    expect((await post(r, t).res).status).toBe(200);
    expect((await post(r, t).res).status).toBe(429);
  });

  it('unreachable Redis: degraded, still admits through the local bucket', async () => {
    const r = await startGateway({ REDIS_URL: UNREACHABLE_REDIS_URL });
    const t = await makeTenant(1_000_000_000, 600, 60);
    const res = await post(r, t).res;
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ratelimit-limit-requests')).toBe('600');
    const ready = await fetch(`${r.base}/readyz`);
    expect(ready.status).toBe(200);
    expect(((await ready.json()) as { redis: string }).redis).toBe('degraded');
  });
});
