import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ResolvedModel } from '../catalogue.ts';
import { createEmbedder } from './embedder.ts';

const SECRET = 'gemini-secret-key';
const vector = (n = 768) => Array.from({ length: n }, (_, i) => i / 1000);

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}

let server: Server;
let base: string;
let seen: Seen[];
let respond: (res: ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        url: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      respond(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen = [];
  respond = (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ embedding: { values: vector() } }));
  };
});

function gemini(): ResolvedModel {
  return {
    provider: { id: 'gemini', baseUrl: 'http://unused/', apiKey: SECRET, models: [] },
    client: {},
    upstreamModel: 'gemini-embedding-001',
    publicId: 'gemini/gemini-embedding-001',
    kind: 'embedding',
    tier: 'small',
    capabilities: { tools: false, json: false, vision: false },
  } as unknown as ResolvedModel;
}

describe('native Gemini embedder', () => {
  it('posts embedContent with the task type and dimensions, key in a header only', async () => {
    const embedder = createEmbedder(gemini(), { geminiNativeBaseUrl: base });
    expect(embedder?.model).toBe('gemini/gemini-embedding-001#semantic_similarity');
    expect(await embedder?.embed('capital of india?', 1000)).toEqual(vector());
    expect(seen).toHaveLength(1);
    const [call] = seen;
    expect(call?.url).toBe('/v1beta/models/gemini-embedding-001:embedContent');
    expect(call?.url).not.toContain(SECRET);
    expect(call?.headers['x-goog-api-key']).toBe(SECRET);
    expect(call?.body).toEqual({
      content: { parts: [{ text: 'capital of india?' }] },
      taskType: 'SEMANTIC_SIMILARITY',
      outputDimensionality: 768,
    });
  });

  it('returns null for a vector of the wrong width', async () => {
    respond = (res) => res.end(JSON.stringify({ embedding: { values: vector(3) } }));
    expect(await createEmbedder(gemini(), { geminiNativeBaseUrl: base })?.embed('x', 1000)).toBe(
      null,
    );
  });

  it('returns null for non-finite or non-numeric values and malformed bodies', async () => {
    const embedder = createEmbedder(gemini(), { geminiNativeBaseUrl: base });
    respond = (res) => res.end(JSON.stringify({ embedding: { values: [...vector(767), 'x'] } }));
    expect(await embedder?.embed('x', 1000)).toBe(null);
    respond = (res) => res.end(JSON.stringify({ data: [{ embedding: vector() }] }));
    expect(await embedder?.embed('x', 1000)).toBe(null);
    respond = (res) => res.end('not json');
    expect(await embedder?.embed('x', 1000)).toBe(null);
  });

  it('returns null on a non-2xx answer', async () => {
    respond = (res) => {
      res.statusCode = 429;
      res.end(JSON.stringify({ error: { message: 'quota' } }));
    };
    expect(await createEmbedder(gemini(), { geminiNativeBaseUrl: base })?.embed('x', 1000)).toBe(
      null,
    );
  });

  it('returns null when the upstream is slower than the timeout', async () => {
    respond = () => undefined;
    const started = Date.now();
    expect(await createEmbedder(gemini(), { geminiNativeBaseUrl: base })?.embed('x', 50)).toBe(
      null,
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('returns null when the server is unreachable', async () => {
    const dead = createEmbedder(gemini(), { geminiNativeBaseUrl: 'http://127.0.0.1:1/v1beta' });
    expect(await dead?.embed('x', 500)).toBe(null);
  });
});
