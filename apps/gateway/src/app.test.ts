import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { ApiError } from './errors.ts';
import { TEST_DATABASE_URL, fakeDatabase } from './test-support.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ErrorBody {
  error: { message: string; type: string; param: string | null; code: string | null };
}

const apps: FastifyInstance[] = [];

function makeApp(env: Record<string, string> = {}, logStream?: Writable): FastifyInstance {
  const config = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    ...env,
  });
  const app = buildApp(config, { logStream, db: fakeDatabase() });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('health', () => {
  it('GET /healthz returns 200 without checking dependencies', async () => {
    const app = makeApp();
    app.readiness.register('db', () => Promise.reject(new Error('down')));
    const res = await app.inject('/healthz');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /readyz is ready with no checks registered', async () => {
    const res = await makeApp().inject('/readyz');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', checks: {}, redis: 'disabled' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('reports each check and 503 when one fails', async () => {
    const app = makeApp();
    app.readiness.register('redis', () => Promise.resolve());
    app.readiness.register('db', () => Promise.reject(new Error('boom')));
    const res = await app.inject('/readyz');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'not_ready',
      checks: { redis: 'ok', db: 'fail' },
      redis: 'disabled',
    });
  });

  it('fails a check that exceeds the timeout, even if it ignores the signal', async () => {
    const app = makeApp({ READINESS_CHECK_TIMEOUT_MS: '30' });
    app.readiness.register('slow', () => new Promise<void>(() => undefined));
    const res = await app.inject('/readyz');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'not_ready',
      checks: { slow: 'fail' },
      redis: 'disabled',
    });
  });

  it('returns 503 draining after setDraining()', async () => {
    const app = makeApp();
    app.readiness.setDraining();
    const res = await app.inject('/readyz');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'draining' });
    expect((await app.inject('/healthz')).statusCode).toBe(200);
  });

  it('a synchronously throwing check fails cleanly without an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const app = makeApp({ READINESS_CHECK_TIMEOUT_MS: '20' });
      app.readiness.register('sync', () => {
        throw new Error('sync boom');
      });
      const res = await app.inject('/readyz');
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({
        status: 'not_ready',
        checks: { sync: 'fail' },
        redis: 'disabled',
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('reports draining if draining starts while checks are in flight', async () => {
    const app = makeApp();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.readiness.register('slow', () => gate);
    const pending = app.inject('/readyz');
    await new Promise((resolve) => setTimeout(resolve, 10));
    app.readiness.setDraining();
    release();
    const res = await pending;
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'draining' });
  });
});

describe('framework errors and draining', () => {
  it('an invalid URL gets an OpenAI-shaped 400 with a request id', async () => {
    const res = await makeApp().inject('/%');
    expect(res.statusCode).toBe(400);
    expect(res.headers['x-request-id']).toMatch(UUID);
    expect(res.json<ErrorBody>().error.type).toBe('invalid_request_error');
    expect(res.json<ErrorBody>().error.code).toBe('invalid_url');
  });

  it('API requests while draining get an OpenAI-shaped 503; probes are exempt', async () => {
    const app = makeApp();
    app.get('/v1/ping', () => ({}));
    app.readiness.setDraining();
    const res = await app.inject('/v1/ping');
    expect(res.statusCode).toBe(503);
    expect(res.headers['x-request-id']).toMatch(UUID);
    expect(res.headers['connection']).toBe('close');
    expect(res.json<ErrorBody>().error).toMatchObject({
      type: 'api_error',
      code: 'service_unavailable',
    });
    expect((await app.inject('/healthz')).statusCode).toBe(200);
  });
});

describe('request id', () => {
  it('echoes a valid incoming id', async () => {
    const res = await makeApp().inject({
      url: '/healthz',
      headers: { 'x-request-id': 'abc.DEF_1-2' },
    });
    expect(res.headers['x-request-id']).toBe('abc.DEF_1-2');
  });

  it.each([['a'.repeat(200)], ['has space']])('replaces invalid id %j with a UUID', async (id) => {
    const res = await makeApp().inject({ url: '/healthz', headers: { 'x-request-id': id } });
    expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('generates an id when none is sent', async () => {
    const res = await makeApp().inject('/healthz');
    expect(res.headers['x-request-id']).toMatch(UUID);
  });
});

describe('errors', () => {
  it('unknown route is a 404 in OpenAI shape with a request id', async () => {
    const res = await makeApp().inject('/nope');
    expect(res.statusCode).toBe(404);
    expect(res.headers['x-request-id']).toMatch(UUID);
    expect(res.json<ErrorBody>().error).toMatchObject({
      type: 'invalid_request_error',
      code: 'not_found',
      param: null,
    });
  });

  it('malformed JSON is a 400 invalid_json', async () => {
    const app = makeApp();
    app.post('/echo', (req) => req.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error).toMatchObject({
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  });

  it('oversized body is a 413', async () => {
    const app = makeApp({ BODY_LIMIT_BYTES: '1024' });
    app.post('/echo', (req) => req.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ pad: 'x'.repeat(2000) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json<ErrorBody>().error.code).toBe('request_too_large');
  });

  it('unsupported content type is a 415', async () => {
    const app = makeApp();
    app.post('/echo', (req) => req.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'text/xml' },
      payload: '<a/>',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json<ErrorBody>().error.type).toBe('invalid_request_error');
  });

  it('an unexpected throw is a generic 500 that does not leak the message', async () => {
    const app = makeApp();
    app.get('/boom', () => {
      throw new Error('secret database password');
    });
    const res = await app.inject('/boom');
    const id = res.headers['x-request-id'];
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret database password');
    expect(res.json<ErrorBody>().error).toEqual({
      message: `Internal error. Request id: ${String(id)}.`,
      type: 'api_error',
      param: null,
      code: 'internal_error',
    });
  });

  it('ApiError 5xx does not leak its message unless expose is set', async () => {
    const app = makeApp();
    app.get('/hidden', () => {
      throw new ApiError(503, 'secret upstream key sk-123', { code: 'provider_down' });
    });
    app.get('/shown', () => {
      throw new ApiError(503, 'Budget service is warming up', { expose: true });
    });
    const hidden = await app.inject('/hidden');
    expect(hidden.statusCode).toBe(503);
    expect(hidden.body).not.toContain('sk-123');
    expect(hidden.json<ErrorBody>().error).toMatchObject({
      message: `Upstream unavailable. Request id: ${String(hidden.headers['x-request-id'])}.`,
      code: 'provider_down',
    });
    const shown = await app.inject('/shown');
    expect(shown.json<ErrorBody>().error.message).toBe('Budget service is warming up');
  });

  it('a SyntaxError thrown by a handler is a 500, not invalid_json', async () => {
    const app = makeApp();
    app.get('/syntax', () => {
      throw new SyntaxError('bad thing inside handler');
    });
    const res = await app.inject('/syntax');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('bad thing');
  });

  it('preserves a non-ApiError error status in 400-599 and sanitizes 5xx', async () => {
    const app = makeApp();
    app.get('/s503', () => {
      throw Object.assign(new Error('internal detail'), { statusCode: 503 });
    });
    app.get('/s999', () => {
      throw Object.assign(new Error('weird'), { statusCode: 999 });
    });
    const a = await app.inject('/s503');
    expect(a.statusCode).toBe(503);
    expect(a.body).not.toContain('internal detail');
    expect((await app.inject('/s999')).statusCode).toBe(500);
  });

  it('forwards allowlisted headers from errors and drops others', async () => {
    const app = makeApp();
    app.get('/limited', () => {
      throw new ApiError(429, 'Slow down', {
        headers: { 'retry-after': 30, 'x-evil': 'nope' },
      });
    });
    const res = await app.inject('/limited');
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.headers['x-evil']).toBeUndefined();
  });

  it('ApiError keeps its status, type and code', async () => {
    const app = makeApp();
    app.get('/auth', () => {
      throw new ApiError(401, 'Bad key');
    });
    app.get('/limited', () => {
      throw new ApiError(429, 'Slow down', { code: 'rate_limit_exceeded', param: 'key' });
    });
    const unauth = await app.inject('/auth');
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json<ErrorBody>().error).toEqual({
      message: 'Bad key',
      type: 'authentication_error',
      param: null,
      code: 'invalid_api_key',
    });
    const limited = await app.inject('/limited');
    expect(limited.statusCode).toBe(429);
    expect(limited.json<ErrorBody>().error).toEqual({
      message: 'Slow down',
      type: 'rate_limit_error',
      param: 'key',
      code: 'rate_limit_exceeded',
    });
  });
});

describe('logging', () => {
  it('never writes the authorization header to logs', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = makeApp({ LOG_LEVEL: 'debug' }, stream);
    app.get('/log-headers', () => ({}));
    await app.inject({
      url: '/log-headers',
      headers: { authorization: 'Bearer gk_supersecret', 'x-api-key': 'sk-topsecret' },
    });
    await app.close();
    const output = lines.join('');
    expect(output).toContain('request_id');
    expect(output).toContain('[Redacted]');
    expect(output).not.toContain('gk_supersecret');
    expect(output).not.toContain('sk-topsecret');
  });
});
