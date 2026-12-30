/**
 * Integration tests for the dashboard back end: OAuth login + session cookie, the admin API behind
 * a session, the stats/request-log API and the public playground. Real Postgres, an in-process
 * mock provider, and a stub `fetch` standing in for GitHub and Cloudflare.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockServer } from '../../../mock-provider/src/server.ts';
import { buildApp } from '../app.ts';
import { signValue } from '../auth/session.ts';
import { loadConfig } from '../config.ts';
import { createDatabase } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { createKey, createTenant } from '../db/repo.ts';
import { createTestDatabase } from '../db/test-db.ts';
import type { TestDatabase } from '../db/test-db.ts';
import { PLAYGROUND_COOKIE } from './playground.ts';

const silent = { error() {}, info() {}, warn() {} };
const DASH = 'https://dash.example.com';
const SECRET = 'x'.repeat(40);

let testDb: TestDatabase;
let mock: Server;
let app: FastifyInstance;
let demoTenantId: string;
let otherTenantId: string;
let demoKeyRaw: string;
let otherKeyRaw: string;
let turnstileOk = true;
const turnstileBodies: string[] = [];

const bodyText = (init?: RequestInit): string =>
  (init?.body as string | URLSearchParams).toString();

const stubFetch = (url: string, init?: RequestInit): Promise<Response> => {
  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
  if (url.includes('login/oauth/access_token')) {
    const code = (JSON.parse(bodyText(init)) as { code: string }).code;
    return code === 'bad' ? json({ error: 'bad_verification_code' }) : json({ access_token: code });
  }
  if (url.includes('api.github.com/user')) {
    const token = String((init?.headers as Record<string, string>).authorization).slice(7);
    return json({ login: token });
  }
  if (url.includes('turnstile')) {
    turnstileBodies.push(bodyText(init));
    return json({ success: turnstileOk });
  }
  return Promise.reject(new Error(`unexpected fetch ${url}`));
};

const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

async function insertUsage(
  tenantId: string,
  keyId: string,
  n: number,
  o: Partial<{
    hoursAgo: number;
    status: number;
    cache: string;
    cost: number;
    latency: number;
    overhead: number;
    fallback: boolean;
    provider: string;
    model: string;
    inTok: number;
    outTok: number;
    errorCode: string;
  }> = {},
): Promise<void> {
  await testDb.pool.query(
    `INSERT INTO usage (ts, request_id, tenant_id, key_id, provider, model, route, input_tokens,
       output_tokens, cost_micros, ttft_ms, latency_ms, overhead_ms, status, cache, fallback, error_code)
     VALUES ($1::timestamptz + ($2 * interval '1 second'), $3, $4, $5, $6, $7, 'gk/cheap', $14, $15,
       $8, 5, $9, $10, $11, $12, $13, $16)`,
    [
      hoursAgo(o.hoursAgo ?? 1),
      n,
      `req-${tenantId}-${o.hoursAgo ?? 1}-${o.status ?? 200}-${o.cache ?? 'miss'}-${n}`,
      tenantId,
      keyId,
      o.provider ?? 'statprov',
      o.model ?? 'stat-model',
      o.cost ?? 100,
      o.latency ?? 100,
      o.overhead ?? 5,
      o.status ?? 200,
      o.cache ?? 'miss',
      o.fallback ?? false,
      o.inTok ?? 1000,
      o.outTok ?? 500,
      o.errorCode ?? null,
    ],
  );
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await migrate(testDb.pool);
  const created = createMockServer({ models: ['mock-small'], latencyMs: 0, chunkDelayMs: 0 });
  mock = created.server;
  const mockUrl = await new Promise<string>((resolve) =>
    mock.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(mock.address() as AddressInfo).port}`),
    ),
  );

  const demo = await createTenant(testDb.pool, {
    name: 'demo',
    plan: 'demo',
    monthlyBudgetMicros: 5_000_000,
  });
  demoTenantId = demo.id;
  const demoKey = await createKey(testDb.pool, {
    tenantId: demo.id,
    rpm: 6000,
    burst: 600,
    debugTrace: true,
  });
  demoKeyRaw = demoKey.key;
  const other = await createTenant(testDb.pool, {
    name: 'other',
    plan: 'pro',
    monthlyBudgetMicros: 5_000_000,
  });
  otherTenantId = other.id;
  const otherKey = await createKey(testDb.pool, { tenantId: other.id, rpm: 60, burst: 10 });
  otherKeyRaw = otherKey.key;

  await testDb.pool.query(
    `INSERT INTO model_prices VALUES ('statprov','stat-model',1000000,2000000,0,'2020-01-01T00:00:00Z')`,
  );
  // Demo tenant: 3 misses (latency 100/200/300), 1 hit and 1 semantic hit (priced: 1000 in x $1/Mtok
  // + 500 out x $2/Mtok = 2000 micros saved each), 1 failed + fallback row, one row 200 days old.
  await insertUsage(demo.id, demoKey.info.id, 1, { latency: 100, overhead: 10, cost: 100 });
  await insertUsage(demo.id, demoKey.info.id, 2, { latency: 200, overhead: 20, cost: 100 });
  await insertUsage(demo.id, demoKey.info.id, 3, { latency: 300, overhead: 30, cost: 100 });
  await insertUsage(demo.id, demoKey.info.id, 4, { cache: 'hit', cost: 0, latency: 5 });
  await insertUsage(demo.id, demoKey.info.id, 5, { cache: 'semantic', cost: 0, latency: 8 });
  await insertUsage(demo.id, demoKey.info.id, 6, { status: 502, fallback: true, latency: 50 });
  await insertUsage(demo.id, demoKey.info.id, 7, { hoursAgo: 200 * 24 });
  await insertUsage(other.id, otherKey.info.id, 8, { cost: 9_999 });
  // Fractional counterfactual charges (1 token x 0.333333 micro = 0.33 -> 1 each), a post-commit
  // stream failure (HTTP 200 + error_code) and a client abort (not a failure).
  await testDb.pool.query(
    `INSERT INTO model_prices VALUES ('fracprov','frac-model',333333,0,0,'2020-01-01T00:00:00Z')`,
  );
  const frac = { provider: 'fracprov', model: 'frac-model', inTok: 1, outTok: 0, cost: 0 };
  for (const h of [1, 2, 3]) {
    await insertUsage(other.id, otherKey.info.id, 20 + h, { ...frac, cache: 'hit', hoursAgo: h });
  }
  await insertUsage(other.id, otherKey.info.id, 30, {
    ...frac,
    errorCode: 'upstream_stream_error',
    latency: 999,
  });
  await insertUsage(other.id, otherKey.info.id, 31, {
    ...frac,
    errorCode: 'client_closed_request',
    latency: 777,
  });

  const db = createDatabase(testDb.pool, silent);
  db.close = async () => {
    db.priceBook.stop();
    await db.usageWriter.shutdown();
  };
  await db.priceBook.load();
  app = buildApp(
    loadConfig({
      DATABASE_URL: testDb.url,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      RETRY_MAX: '0',
      MOCK_BASE_URL: `${mockUrl}/v1`,
      SESSION_SECRET: SECRET,
      DASHBOARD_URL: DASH,
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csecret',
      ADMIN_GITHUB_LOGINS: 'Alice, bob',
      DEMO_API_KEY: demoKey.key,
      TURNSTILE_SECRET: 'ts-secret',
      PLAYGROUND_IP_RPM: '3',
    }),
    { db, fetch: stubFetch },
  );
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await new Promise((resolve) => mock?.close(resolve));
  await testDb?.drop();
});

interface Cookies {
  [name: string]: string;
}

function cookiesOf(setCookie: string | string[] | number | undefined): Cookies {
  const out: Cookies = {};
  for (const line of Array.isArray(setCookie) ? setCookie : [String(setCookie ?? '')]) {
    const [pair] = line.split(';');
    const eq = pair?.indexOf('=') ?? -1;
    if (pair && eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

const header = (c: Cookies): string =>
  Object.entries(c)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

async function signIn(login: string): Promise<string> {
  const start = await app.inject({ url: '/api/auth/login' });
  const state = new URL(String(start.headers.location)).searchParams.get('state');
  const res = await app.inject({
    url: `/api/auth/callback?code=${login}&state=${state}`,
    headers: { cookie: header(cookiesOf(start.headers['set-cookie'])) },
  });
  expect(res.statusCode).toBe(302);
  return header(cookiesOf(res.headers['set-cookie']));
}

describe('GitHub OAuth login', () => {
  it('redirects to GitHub with a state that the callback must echo', async () => {
    const start = await app.inject({ url: '/api/auth/login' });
    expect(start.statusCode).toBe(302);
    const url = new URL(String(start.headers.location));
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(String(start.headers['set-cookie'])).toMatch(/HttpOnly/);

    const stateCookie = header(cookiesOf(start.headers['set-cookie']));
    const wrong = await app.inject({
      url: '/api/auth/callback?code=alice&state=nope',
      headers: { cookie: stateCookie },
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json<{ error: { code: string } }>().error.code).toBe('invalid_oauth_state');
    const noCookie = await app.inject({ url: '/api/auth/callback?code=alice&state=x' });
    expect(noCookie.statusCode).toBe(400);
  });

  it('signs in an allowlisted login case-insensitively, then /me and logout work', async () => {
    const cookie = await signIn('ALICE');
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    expect(me.json()).toEqual({ login: 'ALICE' });
    const anon = await app.inject({ url: '/api/auth/me' });
    expect(anon.statusCode).toBe(401);

    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, origin: DASH },
    });
    expect(out.json()).toEqual({ ok: true });
    expect(String(out.headers['set-cookie'])).toMatch(/gk_session=; Max-Age=0/);
    const evil = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, origin: 'https://evil.example' },
    });
    expect(evil.statusCode).toBe(403);
  });

  it('rejects a login that is not allowlisted, a bad code and does not set a session', async () => {
    const start = await app.inject({ url: '/api/auth/login' });
    const state = new URL(String(start.headers.location)).searchParams.get('state');
    const stateCookie = header(cookiesOf(start.headers['set-cookie']));
    const denied = await app.inject({
      url: `/api/auth/callback?code=mallory&state=${state}`,
      headers: { cookie: stateCookie },
    });
    expect(denied.statusCode).toBe(403);
    expect(String(denied.headers['set-cookie'])).not.toMatch(/gk_session=[^;]/);
    const bad = await app.inject({
      url: `/api/auth/callback?code=bad&state=${state}`,
      headers: { cookie: stateCookie },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: { code: string } }>().error.code).toBe('oauth_code_rejected');
  });
});

describe('admin API with a session', () => {
  it('requires credentials and answers under both /admin and /api/admin', async () => {
    expect((await app.inject({ url: '/api/admin/tenants' })).statusCode).toBe(401);
    const cookie = await signIn('bob');
    const res = await app.inject({ url: '/api/admin/tenants', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const legacy = await app.inject({ url: '/admin/tenants', headers: { cookie } });
    expect(legacy.statusCode).toBe(200);
  });

  it('protects session mutations with JSON content type and Origin', async () => {
    const cookie = await signIn('bob');
    const post = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/tenants',
        headers: { cookie, ...headers },
        payload: JSON.stringify({
          name: `t-${Math.random()}`,
          plan: 'free',
          monthly_budget_micros: 1000,
        }),
      });
    expect((await post({ 'content-type': 'text/plain' })).statusCode).toBe(415);
    expect(
      (await post({ 'content-type': 'application/json', origin: 'https://evil.example' }))
        .statusCode,
    ).toBe(403);
    expect((await post({ 'content-type': 'application/json', origin: DASH })).statusCode).toBe(201);
  });
});

describe('stats API', () => {
  let cookie: string;
  beforeAll(async () => {
    cookie = await signIn('alice');
  });
  const get = (url: string) => app.inject({ url, headers: { cookie } });

  it('needs a session', async () => {
    expect((await app.inject({ url: '/api/stats/overview' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/usage' })).statusCode).toBe(401);
  });

  it('aggregates the overview, including saved_micros from model_prices', async () => {
    const res = await get(`/api/stats/overview?tenant=${demoTenantId}`);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      requests: 6,
      errors: 1,
      spend_micros: 400,
      saved_micros: 4000,
      cache: { hit: 1, semantic: 1, miss: 4, bypass: 0 },
      fallbacks: 1,
    });
    const all = await get('/api/stats/overview');
    expect(all.json<{ requests: number }>().requests).toBe(12);
  });

  it('computes percentiles (null when there is no data)', async () => {
    const body = (await get(`/api/stats/overview?tenant=${demoTenantId}`)).json<{
      overhead_ms: { p50: number };
    }>();
    expect(body.overhead_ms.p50).toBeGreaterThan(0);
    const empty = await get(
      `/api/stats/overview?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z`,
    );
    expect(empty.json()).toMatchObject({
      requests: 0,
      latency_ms: { p50: null, p95: null },
    });
  });

  it('rejects ranges over 92 days and malformed dates', async () => {
    const long = await get('/api/stats/overview?from=2025-01-01T00:00:00Z&to=2025-06-01T00:00:00Z');
    expect(long.statusCode).toBe(400);
    expect((await get('/api/stats/overview?from=yesterday')).statusCode).toBe(400);
    expect((await get('/api/usage?limit=9999')).statusCode).toBe(400);
  });

  it('returns models, providers and a day timeseries', async () => {
    const models = (await get('/api/stats/models')).json<{
      models: { model: string; requests: number; p50_ms: number }[];
    }>();
    const row = models.models.find((m) => m.model === 'stat-model');
    expect(row?.requests).toBe(7);
    expect(row?.p50_ms).toBe(150);
    const providers = (await get('/api/stats/providers')).json<{
      providers: { provider: string; errors: number; error_rate: number }[];
    }>();
    expect(providers.providers.find((p) => p.provider === 'statprov')).toMatchObject({
      errors: 1,
    });
    const ts = (await get('/api/stats/timeseries?bucket=day')).json<{
      object: string;
      data: { requests: number }[];
    }>();
    expect(ts.object).toBe('list');
    expect(ts.data.reduce((n, r) => n + Number(r.requests), 0)).toBe(12);
    expect((await get('/api/stats/timeseries?bucket=week')).statusCode).toBe(400);
  });

  it('paginates the request log with a keyset cursor and filters', async () => {
    const page1 = (await get(`/api/usage?limit=3&tenant=${demoTenantId}`)).json<{
      data: { request_id: string }[];
      next_before: string | null;
    }>();
    expect(page1.data).toHaveLength(3);
    expect(page1.next_before).toBeTruthy();
    const page2 = (
      await get(
        `/api/usage?limit=3&tenant=${demoTenantId}&before=${encodeURIComponent(page1.next_before ?? '')}`,
      )
    ).json<{ data: { request_id: string }[]; next_before: string | null }>();
    const ids = [...page1.data, ...page2.data].map((r) => r.request_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(page2.data).toHaveLength(3);
    const errors = (await get('/api/usage?status=error')).json<{ data: { status: number }[] }>();
    expect(errors.data.map((r) => r.status).sort()).toEqual([200, 502]);
    const injection = await get(`/api/usage?provider=${encodeURIComponent("x' OR '1'='1")}`);
    expect(injection.json<{ data: unknown[] }>().data).toEqual([]);
  });
});

describe('public stats', () => {
  it('needs no login and is forced to the demo tenant', async () => {
    const res = await app.inject({ url: `/api/public/stats/overview?tenant=${otherTenantId}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.json<{ requests: number; spend_micros: number }>()).toMatchObject({
      requests: 6,
      spend_micros: 400,
    });
    const ts = await app.inject({ url: '/api/public/stats/timeseries' });
    expect(ts.statusCode).toBe(200);
    const models = await app.inject({ url: '/api/public/stats/models' });
    expect(models.statusCode).toBe(200);
  });
});

describe('playground', () => {
  const sessionHeaders = { 'content-type': 'application/json', origin: DASH };
  const chat = (cookie: string | undefined, ip = '10.0.0.1') =>
    app.inject({
      method: 'POST',
      url: '/api/playground/v1/chat/completions',
      remoteAddress: ip,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      payload: JSON.stringify({
        model: 'mock/mock-small',
        messages: [{ role: 'user', content: 'hello playground' }],
      }),
    });

  it('requires a cookie obtained through Turnstile', async () => {
    expect((await chat(undefined)).statusCode).toBe(401);
    turnstileOk = false;
    const denied = await app.inject({
      method: 'POST',
      url: '/api/playground/session',
      headers: sessionHeaders,
      payload: JSON.stringify({ turnstileToken: 'nope' }),
      remoteAddress: '10.0.0.9',
    });
    expect(denied.statusCode).toBe(403);
    turnstileOk = true;
  });

  it('serves chat with the demo key (never exposed) and a trace header, then limits per session', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/playground/session',
      headers: sessionHeaders,
      payload: JSON.stringify({ turnstileToken: 'ok-token' }),
      remoteAddress: '10.0.0.2',
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toEqual({ ok: true, expires_in: 1800 });
    expect(turnstileBodies.at(-1)).toContain('ok-token');
    expect(turnstileBodies.at(-1)).toContain('10.0.0.2');
    const cookie = header(cookiesOf(created.headers['set-cookie']));

    const first = await chat(cookie, '10.0.0.2');
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-gatekeeper-trace']).toBeTruthy();
    expect(JSON.stringify(first.headers)).not.toContain(demoKeyRaw);

    // The cookie names a session, not an IP: the same cookie works from another address (proxies
    // rotate egress IPs) and those calls count toward the same per-session limit.
    expect((await chat(cookie, '10.0.0.77')).statusCode).toBe(200);

    await chat(cookie, '10.0.0.2');
    const limited = await chat(cookie, '10.0.0.2');
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // A fresh session (one more Turnstile solve) has its own allowance, even from the same IP.
    const second = await app.inject({
      method: 'POST',
      url: '/api/playground/session',
      headers: sessionHeaders,
      payload: JSON.stringify({ turnstileToken: 'ok-token' }),
      remoteAddress: '10.0.0.2',
    });
    expect(
      (await chat(header(cookiesOf(second.headers['set-cookie'])), '10.0.0.2')).statusCode,
    ).toBe(200);

    // A validly signed cookie without a session id (the old IP-bound format) is refused.
    const legacy = `${PLAYGROUND_COOKIE}=${signValue(SECRET, 'play', { ip: 'abc', exp: Math.floor(Date.now() / 1000) + 600 })}`;
    expect((await chat(legacy, '10.0.0.2')).statusCode).toBe(401);

    await app.ready();
    await app.inject({ method: 'GET', url: '/healthz' });
    const models = await app.inject({
      url: '/api/playground/v1/models',
      headers: { cookie },
      remoteAddress: '10.0.0.2',
    });
    expect(models.statusCode).toBe(200);

    let n = 0;
    for (let i = 0; i < 40 && n === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const rows = await testDb.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM usage WHERE tenant_id = $1 AND route <> 'gk/cheap'`,
        [demoTenantId],
      );
      n = Number(rows.rows[0]?.n);
    }
    expect(n).toBeGreaterThanOrEqual(1);
  });
});

describe('failure semantics and saved_micros', () => {
  let cookie: string;
  beforeAll(async () => {
    cookie = await signIn('alice');
  });
  const get = (url: string) => app.inject({ url, headers: { cookie } });

  it('counts post-commit stream errors as failures but not client aborts', async () => {
    const o = (await get(`/api/stats/overview?tenant=${otherTenantId}`)).json<{
      requests: number;
      errors: number;
    }>();
    expect(o).toMatchObject({ requests: 6, errors: 1 });
    const providers = (await get(`/api/stats/providers?tenant=${otherTenantId}`)).json<{
      providers: { provider: string; requests: number; errors: number; error_rate: number }[];
    }>();
    expect(providers.providers.find((p) => p.provider === 'fracprov')).toMatchObject({
      requests: 5,
      errors: 1,
      error_rate: 0.2,
    });
    // Only the aborted request counts towards latency percentiles: hits and the failure are out.
    const models = (await get(`/api/stats/models?tenant=${otherTenantId}`)).json<{
      models: { model: string; p50_ms: number }[];
    }>();
    expect(models.models.find((m) => m.model === 'frac-model')?.p50_ms).toBe(777);
    const failed = (await get(`/api/usage?status=error&tenant=${otherTenantId}`)).json<{
      data: { error_code: string }[];
    }>();
    expect(failed.data.map((r) => r.error_code)).toEqual(['upstream_stream_error']);
    const ok = (await get(`/api/usage?status=ok&tenant=${otherTenantId}&limit=200`)).json<{
      data: { error_code: string | null }[];
    }>();
    expect(ok.data).toHaveLength(5);
    expect(ok.data.some((r) => r.error_code === 'client_closed_request')).toBe(true);
  });

  it('rounds each hit up to whole micros so overview equals the sum of buckets', async () => {
    const q = `tenant=${otherTenantId}`;
    const overview = (await get(`/api/stats/overview?${q}`)).json<{ saved_micros: number }>();
    expect(overview.saved_micros).toBe(3);
    for (const bucket of ['hour', 'day']) {
      const ts = (await get(`/api/stats/timeseries?${q}&bucket=${bucket}`)).json<{
        data: { saved_micros: number }[];
      }>();
      expect(ts.data.reduce((n, r) => n + Number(r.saved_micros), 0)).toBe(overview.saved_micros);
    }
  });
});

describe('DEMO_API_KEY must belong to a demo tenant', () => {
  it('disables the playground (503) and public stats (404) for a non-demo key', async () => {
    const db = createDatabase(testDb.pool, silent);
    db.close = async () => {
      db.priceBook.stop();
      await db.usageWriter.shutdown();
    };
    await db.priceBook.load();
    const bad = buildApp(
      loadConfig({
        DATABASE_URL: testDb.url,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        MOCK_BASE_URL: 'http://127.0.0.1:9/v1',
        SESSION_SECRET: SECRET,
        DEMO_API_KEY: otherKeyRaw,
      }),
      { db, fetch: stubFetch },
    );
    try {
      const created = await bad.inject({
        method: 'POST',
        url: '/api/playground/session',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
        remoteAddress: '10.1.1.1',
      });
      expect(created.statusCode).toBe(200);
      const chat = await bad.inject({
        method: 'POST',
        url: '/api/playground/v1/chat/completions',
        remoteAddress: '10.1.1.1',
        headers: {
          'content-type': 'application/json',
          cookie: header(cookiesOf(created.headers['set-cookie'])),
        },
        payload: JSON.stringify({ model: 'mock/mock-small', messages: [] }),
      });
      expect(chat.statusCode).toBe(503);
      expect(chat.json<{ error: { code: string } }>().error.code).toBe('service_unavailable');
      expect((await bad.inject({ url: '/api/public/stats/overview' })).statusCode).toBe(404);
    } finally {
      await bad.close();
    }
  });
});
