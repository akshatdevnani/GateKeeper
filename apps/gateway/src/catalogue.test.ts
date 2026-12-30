import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';
import { buildCatalogue } from './catalogue.ts';
import { ConfigError, loadConfig } from './config.ts';
import { TEST_AUTH_HEADER, TEST_DATABASE_URL, fakeDatabase } from './test-support.ts';

const BASE = { DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: 'test', LOG_LEVEL: 'silent' };
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function models(env: Record<string, string>): Promise<string[]> {
  const app = buildApp(loadConfig({ ...BASE, ...env }), { db: fakeDatabase() });
  apps.push(app);
  const res = await app.inject({ method: 'GET', url: '/v1/models', headers: TEST_AUTH_HEADER });
  expect(res.statusCode).toBe(200);
  const body = res.json<{
    object: string;
    data: { id: string; object: string; created: number; owned_by: string }[];
  }>();
  expect(body.object).toBe('list');
  for (const m of body.data) {
    expect(m.object).toBe('model');
    expect(m.created).toBe(1_700_000_000);
    expect(m.owned_by).toBe(m.id.startsWith('gk/') ? 'gatekeeper' : m.id.split('/')[0]);
  }
  return body.data.map((m) => m.id);
}

describe('provider config', () => {
  it('enables a provider only when its required settings are present', () => {
    expect(loadConfig(BASE).providers).toEqual([]);
    expect(loadConfig({ ...BASE, GROQ_BASE_URL: 'https://example.com/v1' }).providers).toEqual([]);
    const ids = loadConfig({
      ...BASE,
      MOCK_BASE_URL: 'http://127.0.0.1:4010/v1',
      GROQ_API_KEY: 'k',
      OLLAMA_BASE_URL: 'http://127.0.0.1:11434/v1',
    }).providers.map((p) => p.id);
    expect(ids).toEqual(['mock', 'groq', 'ollama']);
  });

  it('treats empty strings as unset', () => {
    const config = loadConfig({
      ...BASE,
      MOCK_BASE_URL: '',
      GROQ_API_KEY: '',
      OLLAMA_BASE_URL: '',
    });
    expect(config.providers).toEqual([]);
  });

  it('validates URLs, model lists and timeouts', () => {
    expect(() => loadConfig({ ...BASE, MOCK_BASE_URL: 'not a url' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, OLLAMA_BASE_URL: 'ftp://host/v1' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, MOCK_MODELS: ' , ' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, UPSTREAM_IDLE_TIMEOUT_MS: '2147483648' })).toThrow(
      ConfigError,
    );
  });
});

describe('GET /v1/models', () => {
  it('lists nothing when no provider is enabled', async () => {
    expect(await models({})).toEqual([]);
  });

  it('lists only enabled providers with prefixed ids, then the aliases', async () => {
    const aliases = ['gk/cheap', 'gk/fast', 'gk/smart', 'gk/auto'];
    expect(await models({ MOCK_BASE_URL: 'http://127.0.0.1:1/v1', GROQ_API_KEY: 'k' })).toEqual([
      'mock/mock-small',
      'mock/mock-large',
      'mock/mock-embed',
      'groq/openai/gpt-oss-20b',
      'groq/openai/gpt-oss-120b',
      ...aliases,
    ]);
    expect(await models({ OLLAMA_BASE_URL: 'http://127.0.0.1:1/v1' })).toEqual([
      'ollama/llama3.2',
      'ollama/nomic-embed-text',
      ...aliases,
    ]);
  });
});

describe('catalogue', () => {
  it('resolves a public id and splits only at the first slash', () => {
    const catalogue = buildCatalogue(
      loadConfig({
        ...BASE,
        GROQ_API_KEY: 'k',
        GROQ_MODELS: 'meta-llama/llama-4',
        MOCK_BASE_URL: 'http://127.0.0.1:1/v1',
      }),
    );
    const resolved = catalogue.resolve('groq/meta-llama/llama-4');
    expect(resolved?.upstreamModel).toBe('meta-llama/llama-4');
    expect(resolved?.provider.supportsIncludeUsage).toBe(true);
    expect(catalogue.resolve('groq/nope')).toBeUndefined();
    expect(catalogue.resolve('mock-small')).toBeUndefined();
  });
});
