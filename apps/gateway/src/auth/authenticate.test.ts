import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { TEST_DATABASE_URL, testRecord } from '../test-support.ts';
import { generateApiKey, hashApiKey } from './keys.ts';
import type { KeyRecord, KeyStore } from './store.ts';

interface ErrorBody {
  error: { message: string; type: string; param: string | null; code: string | null };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const good = generateApiKey();
const revoked = generateApiKey();
const disabled = generateApiKey();
const unknown = generateApiKey();

function setup() {
  const records = new Map<string, KeyRecord>([
    [hashApiKey(good).toString('hex'), testRecord(good)],
    [hashApiKey(revoked).toString('hex'), testRecord(revoked, { revoked: true })],
    [hashApiKey(disabled).toString('hex'), testRecord(disabled, { tenantDisabled: true })],
  ]);
  const state = { calls: 0, fail: false };
  const keyStore: KeyStore = {
    findKeyByHash(hash) {
      state.calls++;
      if (state.fail) return Promise.reject(new Error('connection refused'));
      return Promise.resolve(records.get(hash.toString('hex')));
    },
  };
  const touched: string[] = [];
  const app = buildApp(
    loadConfig({ DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: 'test', LOG_LEVEL: 'silent' }),
    { db: { keyStore, touchKey: (id) => touched.push(id) } },
  );
  apps.push(app);
  return { app, state, touched };
}

const get = (app: FastifyInstance, authorization?: string) =>
  app.inject({ url: '/v1/models', ...(authorization && { headers: { authorization } }) });

describe('authentication on /v1/*', () => {
  it('rejects a missing header with 401 and www-authenticate', async () => {
    const { app } = setup();
    const res = await get(app);
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json<ErrorBody>().error).toMatchObject({
      type: 'authentication_error',
      code: 'invalid_api_key',
    });
    expect(res.json<ErrorBody>().error.message).toContain("didn't provide an API key");
  });

  it('answers malformed, unknown, revoked and disabled-tenant keys identically', async () => {
    const { app } = setup();
    const bodies: string[] = [];
    for (const key of ['gk_short', unknown, revoked, disabled]) {
      const res = await get(app, `Bearer ${key}`);
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({
      error: { message: 'Invalid API key provided.', code: 'invalid_api_key' },
    });
  });

  it('does not query the store for a malformed key', async () => {
    const { app, state } = setup();
    await get(app, 'Bearer gk_short');
    await get(app, 'Basic abc');
    expect(state.calls).toBe(0);
  });

  it('accepts a valid key, with a case-insensitive scheme, and marks it used', async () => {
    const { app, touched } = setup();
    expect((await get(app, `Bearer ${good}`)).statusCode).toBe(200);
    expect((await get(app, `bearer ${good}`)).statusCode).toBe(200);
    expect(touched).toEqual([testRecord(good).keyId, testRecord(good).keyId]);
  });

  it('returns 503 when the lookup fails, but keeps serving cached keys', async () => {
    const { app, state } = setup();
    state.fail = true;
    const down = await get(app, `Bearer ${good}`);
    expect(down.statusCode).toBe(503);
    expect(down.json<ErrorBody>().error).toMatchObject({ code: 'service_unavailable' });
    expect(down.body).not.toContain('connection refused');

    state.fail = false;
    expect((await get(app, `Bearer ${good}`)).statusCode).toBe(200);
    state.fail = true;
    expect((await get(app, `Bearer ${good}`)).statusCode).toBe(200);
  });

  it('does not require a key on /healthz or /readyz', async () => {
    const { app } = setup();
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/readyz')).statusCode).toBe(200);
  });

  it('cannot be bypassed through URL normalisation, absolute-form targets, HEAD or other methods', async () => {
    const { app, state } = setup();
    const attempts: Array<{ method: 'GET' | 'HEAD' | 'POST'; url: string }> = [
      { method: 'GET', url: '/%76%31/models' },
      { method: 'GET', url: '/%761/models' },
      { method: 'GET', url: '/v1/%6dodels' },
      { method: 'GET', url: 'http://localhost/v1/models' },
      { method: 'GET', url: 'http://localhost/%761/models' },
      { method: 'GET', url: '/v1/models/' },
      { method: 'GET', url: '/v1/models?x=1' },
      { method: 'HEAD', url: '/v1/models' },
      { method: 'HEAD', url: 'http://localhost/v1/models' },
      { method: 'POST', url: '/%761/chat/completions' },
      { method: 'POST', url: 'http://localhost/v1/chat/completions' },
    ];
    for (const { method, url } of attempts) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect([401, 404], `${method} ${url}`).toContain(res.statusCode);
    }
    expect(state.calls).toBe(0);
  });
});
