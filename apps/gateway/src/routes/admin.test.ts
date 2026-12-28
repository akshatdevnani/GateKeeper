import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { createDatabase } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { createTestDatabase } from '../db/test-db.ts';
import type { TestDatabase } from '../db/test-db.ts';

const ADMIN_TOKEN = 'a-test-admin-token-that-is-long-enough-123';
const silent = { error() {}, info() {}, warn() {} };

let testDb: TestDatabase;
let app: FastifyInstance;
let appWithoutAdmin: FastifyInstance;

const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  MOCK_BASE_URL: 'http://127.0.0.1:9/v1',
  ...extra,
});

beforeAll(async () => {
  testDb = await createTestDatabase();
  await migrate(testDb.pool);
  const config = loadConfig(env({ DATABASE_URL: testDb.url, ADMIN_TOKEN }));
  app = buildApp(config, { db: createDatabase(testDb.pool, silent) });
  appWithoutAdmin = buildApp(loadConfig(env({ DATABASE_URL: testDb.url })), {
    db: {
      pool: testDb.pool,
      keyStore: { findKeyByHash: () => Promise.resolve(undefined) },
    },
  });
});

afterAll(async () => {
  await appWithoutAdmin?.close();
  await app?.close(); // closes the pool through the onClose hook
  await testDb?.drop();
});

const admin = { authorization: `Bearer ${ADMIN_TOKEN}` };

interface Tenant {
  id: string;
  plan: string;
  monthly_budget_micros: number;
  disabled_at: string | null;
}
interface KeyBody {
  id: string;
  key?: string;
  prefix: string;
  revoked_at: string | null;
  key_hash?: unknown;
}
interface ErrorBody {
  error: { code: string; type: string };
}

describe('admin API (real Postgres)', () => {
  it('does not exist when ADMIN_TOKEN is unset', async () => {
    const res = await appWithoutAdmin.inject({ url: '/admin/tenants', headers: admin });
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('not_found');
  });

  it('rejects a missing or wrong token, and tenant keys', async () => {
    for (const headers of [{}, { authorization: 'Bearer nope' }, { authorization: 'Basic abc' }]) {
      const res = await app.inject({ url: '/admin/tenants', headers });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json<ErrorBody>().error).toMatchObject({
        type: 'authentication_error',
        code: 'invalid_api_key',
      });
    }
  });

  it('validates bodies and ids with OpenAI-shaped 400s', async () => {
    const post = (url: string, payload: unknown) =>
      app.inject({ method: 'POST', url, headers: admin, payload: payload as object });
    expect(
      (await post('/admin/tenants', { name: 'x', plan: 'gold', monthly_budget_micros: 1 }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post('/admin/tenants', { name: 'x', plan: 'free', monthly_budget_micros: 1.5 }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post('/admin/tenants', { name: 'x', plan: 'free', monthly_budget_micros: -1 }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await post('/admin/tenants', {
          name: 'x',
          plan: 'free',
          monthly_budget_micros: 1,
          extra: 1,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ url: '/admin/tenants/not-a-uuid', headers: admin })).statusCode,
    ).toBe(400);
    const missing = await app.inject({
      url: '/admin/tenants/00000000-0000-4000-8000-000000000000',
      headers: admin,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<ErrorBody>().error.code).toBe('not_found');
  });

  it('creates a tenant and a key, which then works on /v1/models until revoked', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/admin/tenants',
      headers: admin,
      payload: { name: 'acme', plan: 'pro', monthly_budget_micros: 25_000_000 },
    });
    expect(created.statusCode).toBe(201);
    const tenant = created.json<Tenant>();
    expect(tenant).toMatchObject({
      plan: 'pro',
      monthly_budget_micros: 25_000_000,
      disabled_at: null,
    });

    expect(
      (await app.inject({ url: `/admin/tenants/${tenant.id}`, headers: admin })).json<Tenant>(),
    ).toEqual(tenant);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/admin/tenants/${tenant.id}`,
      headers: admin,
      payload: { monthly_budget_micros: 30_000_000 },
    });
    expect(patched.json<Tenant>().monthly_budget_micros).toBe(30_000_000);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/admin/tenants/${tenant.id}`,
          headers: admin,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);

    const keyRes = await app.inject({
      method: 'POST',
      url: `/admin/tenants/${tenant.id}/keys`,
      headers: admin,
      payload: { name: 'ci', rpm: 60, burst: 10 },
    });
    expect(keyRes.statusCode).toBe(201);
    expect(keyRes.headers['cache-control']).toBe('no-store');
    const key = keyRes.json<KeyBody>();
    expect(key.key).toMatch(/^gk_[A-Za-z0-9_-]{43}$/);
    expect(key.prefix).toBe(key.key?.slice(0, 8));

    const models = () =>
      app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${key.key ?? ''}` } });
    expect((await models()).statusCode).toBe(200);

    const list = await app.inject({ url: `/admin/tenants/${tenant.id}/keys`, headers: admin });
    expect(list.body).not.toContain(key.key);
    expect(list.body).not.toContain('key_hash');
    expect(list.json<{ data: KeyBody[] }>().data[0]).toMatchObject({
      id: key.id,
      prefix: key.prefix,
    });

    const revoked = await app.inject({
      method: 'POST',
      url: `/admin/keys/${key.id}/revoke`,
      headers: admin,
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json<KeyBody>().revoked_at).not.toBeNull();
    expect(revoked.body).not.toContain('key_hash');
    expect((await models()).statusCode).toBe(401);
  });

  it('revoking with an uppercase id still evicts the cached key on this replica', async () => {
    const tenant = (
      await app.inject({
        method: 'POST',
        url: '/admin/tenants',
        headers: admin,
        payload: { name: 'upper', plan: 'pro', monthly_budget_micros: 1 },
      })
    ).json<Tenant>();
    const key = (
      await app.inject({
        method: 'POST',
        url: `/admin/tenants/${tenant.id}/keys`,
        headers: admin,
        payload: { rpm: 1, burst: 1 },
      })
    ).json<KeyBody>();
    const models = () =>
      app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${key.key ?? ''}` } });
    expect((await models()).statusCode).toBe(200);
    const res = await app.inject({
      method: 'POST',
      url: `/admin/keys/${key.id.toUpperCase()}/revoke`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    expect((await models()).statusCode).toBe(401);
  });

  it('refuses keys for a disabled tenant and debug_trace on a free plan', async () => {
    const t = (
      await app.inject({
        method: 'POST',
        url: '/admin/tenants',
        headers: admin,
        payload: { name: 'rules', plan: 'free', monthly_budget_micros: 0 },
      })
    ).json<Tenant>();
    const keyUrl = `/admin/tenants/${t.id}/keys`;
    const debug = await app.inject({
      method: 'POST',
      url: keyUrl,
      headers: admin,
      payload: { rpm: 1, burst: 1, debug_trace: true },
    });
    expect(debug.statusCode).toBe(400);
    await app.inject({
      method: 'PATCH',
      url: `/admin/tenants/${t.id}`,
      headers: admin,
      payload: { disabled: true },
    });
    const disabled = await app.inject({
      method: 'POST',
      url: keyUrl,
      headers: admin,
      payload: { rpm: 1, burst: 1 },
    });
    expect(disabled.statusCode).toBe(400);
  });
});
