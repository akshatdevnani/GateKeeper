import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAICompatibleClient, readBodyText, readWithIdleTimeout } from './index.ts';
import type { ChatResult, UpstreamResponse } from './index.ts';

const servers: http.Server[] = [];
let lastAuth: string | undefined;

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

afterEach(async () => {
  lastAuth = undefined;
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

function client(baseUrl: string, apiKey?: string, t = {}): OpenAICompatibleClient {
  return new OpenAICompatibleClient(
    { id: 'test', baseUrl, apiKey, models: ['m'], supportsIncludeUsage: true },
    t,
  );
}

function expectOk(r: ChatResult): UpstreamResponse {
  if (!r.ok) throw r.error;
  return r;
}

describe('OpenAICompatibleClient', () => {
  it('posts JSON with the bearer token only when a key is set', async () => {
    const base = await serve((req, res) => {
      lastAuth = req.headers.authorization;
      res.setHeader('content-type', 'application/json');
      req.resume();
      req.on('end', () => res.end('{"ok":true}'));
    });
    const withKey = expectOk(await client(base, 'sk-secret').chat({ a: 1 }, { stream: false }));
    expect(await readBodyText(withKey)).toBe('{"ok":true}');
    withKey.dispose();
    expect(lastAuth).toBe('Bearer sk-secret');

    const noKey = expectOk(await client(base).chat({ a: 1 }, { stream: false }));
    await readBodyText(noKey);
    noKey.dispose();
    expect(lastAuth).toBeUndefined();
  });

  it('embeddings() posts to /embeddings as non-stream JSON with the bearer token', async () => {
    let url: string | undefined;
    let accept: string | undefined;
    const base = await serve((req, res) => {
      url = req.url;
      accept = req.headers.accept;
      lastAuth = req.headers.authorization;
      res.setHeader('content-type', 'application/json');
      req.resume();
      req.on('end', () => res.end('{"data":[{"embedding":[0.1]}]}'));
    });
    const r = expectOk(
      await client(base, 'sk-secret').embeddings({ input: 'x' }, { stream: true }),
    );
    expect(await readBodyText(r)).toBe('{"data":[{"embedding":[0.1]}]}');
    r.dispose();
    expect(url).toBe('/v1/embeddings');
    expect(accept).toBe('application/json');
    expect(lastAuth).toBe('Bearer sk-secret');
  });

  it('returns a typed http error with message, retry-after and no key', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(429, { 'retry-after': '7', 'content-type': 'application/json' });
      res.end('{"error":{"message":"slow down"}}');
    });
    const r = await client(base, 'sk-secret').chat({}, { stream: false });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatchObject({
      kind: 'http',
      status: 429,
      retryAfter: 7,
      upstreamMessage: 'slow down',
    });
    expect(JSON.stringify([r.error.message, r.error.upstreamMessage])).not.toContain('sk-secret');
  });

  it('extracts only structured error fields, never raw body text', async () => {
    const base = await serve((req, res) => {
      res.writeHead(400);
      res.end(
        req.url?.includes('json')
          ? '{"error":{"message":"m","type":"t","code":42}}'
          : 'Bearer leaked',
      );
    });
    const structured = await client(`${base}/json`).chat({}, { stream: false });
    if (structured.ok) throw new Error('expected failure');
    expect(structured.error).toMatchObject({
      upstreamMessage: 'm',
      upstreamType: 't',
      upstreamCode: '42',
    });
    const raw = await client(base).chat({}, { stream: false });
    if (raw.ok) throw new Error('expected failure');
    expect(raw.error.upstreamMessage).toBeUndefined();
    expect(raw.error.message).not.toContain('leaked');
  });

  it('keeps the status and retry-after when the error body stalls', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(429, { 'retry-after': '5', 'content-length': '1000' });
      res.flushHeaders();
      res.write('{"error":');
    });
    const started = Date.now();
    const r = await client(base).chat({}, { stream: false });
    expect(Date.now() - started).toBeLessThan(4000);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toMatchObject({ kind: 'http', status: 429, retryAfter: 5 });
    expect(r.error.upstreamMessage).toBeUndefined();
  }, 10_000);

  it('bounds the error body it reads', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(500);
      res.end('x'.repeat(500_000));
    });
    const r = await client(base).chat({}, { stream: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.upstreamMessage).toBeUndefined();
  });

  it('reports a network error without leaking the key', async () => {
    const base = await serve((_req, res) => res.end());
    await Promise.all(
      servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
    const r = await client(base, 'sk-secret').chat({}, { stream: false });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe('network');
      expect(r.error.message).not.toContain('sk-secret');
    }
  });

  it('times out waiting for headers', async () => {
    const base = await serve(() => undefined);
    const r = await client(base, undefined, { headersTimeoutMs: 50 }).chat({}, { stream: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('timeout');
  });

  it('applies the total timeout while reading a non-stream body', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200);
      res.write('{"partial":');
    });
    const res = expectOk(
      await client(base, undefined, { totalTimeoutMs: 100 }).chat({}, { stream: false }),
    );
    await expect(readBodyText(res)).rejects.toMatchObject({ kind: 'timeout' });
    res.dispose();
  });

  it('distinguishes caller abort from timeout', async () => {
    const base = await serve(() => undefined);
    const ac = new AbortController();
    const pending = client(base).chat({}, { stream: false, signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('aborted');
  });

  it('times out an idle stream but not a slow-yet-steady one', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      setTimeout(() => res.write('data: 2\n\n'), 40);
      // then silence
    });
    const res = expectOk(await client(base).chat({}, { stream: true }));
    const seen: string[] = [];
    const run = async (): Promise<void> => {
      for await (const chunk of readWithIdleTimeout(res, 120)) {
        seen.push(new TextDecoder().decode(chunk));
      }
    };
    await expect(run()).rejects.toMatchObject({ kind: 'timeout' });
    expect(seen.join('')).toBe('data: 1\n\ndata: 2\n\n');
    res.dispose();
  });

  it('reports aborted when the caller cancels mid-stream', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200);
      res.write('data: 1\n\n');
    });
    const ac = new AbortController();
    const res = expectOk(await client(base).chat({}, { stream: true, signal: ac.signal }));
    const run = async (): Promise<void> => {
      let count = 0;
      for await (const chunk of readWithIdleTimeout(res, 5000)) {
        count += chunk.length;
        ac.abort();
      }
      expect(count).toBeGreaterThan(0);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'aborted' });
    res.dispose();
  });
});
