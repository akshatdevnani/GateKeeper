import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadDatabaseConfig } from './config.ts';

const DB = 'postgres://u:p@127.0.0.1:5432/gk';

describe('loadConfig', () => {
  it('applies defaults and freezes the result', () => {
    const config = loadConfig({ DATABASE_URL: DB });
    expect(config).toEqual({
      databaseUrl: DB,
      databasePoolMax: 10,
      databaseStatementTimeoutMs: 5000,
      migrateOnBoot: true,
      adminToken: undefined,
      authCacheTtlMs: 30000,
      authNegativeCacheTtlMs: 5000,
      authCacheMaxEntries: 10000,
      host: '127.0.0.1',
      port: 8080,
      logLevel: 'info',
      nodeEnv: 'development',
      bodyLimitBytes: 4194304,
      shutdownTimeoutMs: 10000,
      readinessCheckTimeoutMs: 2000,
      upstreamHeadersTimeoutMs: 30000,
      upstreamIdleTimeoutMs: 60000,
      upstreamTotalTimeoutMs: 120000,
      upstreamDeadlineMs: 60000,
      retry: { maxRetries: 2, baseMs: 200, capMs: 2000 },
      breaker: { failureThreshold: 5, windowMs: 30000, cooldownMs: 15000 },
      providers: [],
      redisUrl: undefined,
      redisCommandTimeoutMs: 100,
      gatewayReplicas: 1,
      cacheExactTtlS: 86400,
      cacheMaxTemperature: 0.2,
      cacheMaxEntryBytes: 65536,
      semcacheEmbeddingModel: undefined,
      geminiNativeBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      semcacheThreshold: 0.95,
      semcacheEmbedTimeoutMs: 1000,
      semcacheLookupTimeoutMs: 100,
      semcacheVerifierModel: undefined,
      semcacheVerifierTimeoutMs: 1500,
      semcacheVerifierReasoningEffort: undefined,
      semcacheTtlS: 604800,
      piiMasking: true,
      injectionThreshold: 0.8,
      injectionAction: 'block',
      sessionSecret: undefined,
      dashboardUrl: undefined,
      oauth: undefined,
      adminDevLogin: undefined,
      demoApiKey: undefined,
      turnstileSecret: undefined,
      playgroundIpRpm: 10,
      trustProxyHops: 0,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('validates the dashboard, OAuth and playground groups', () => {
    const base = { DATABASE_URL: DB, SESSION_SECRET: 's'.repeat(32) };
    const oauth = {
      GITHUB_CLIENT_ID: 'id',
      GITHUB_CLIENT_SECRET: 'secret',
      ADMIN_GITHUB_LOGINS: 'Ann, bob',
      DASHBOARD_URL: 'https://dash.example.com',
    };
    expect(loadConfig({ ...base, ...oauth }).oauth).toEqual({
      clientId: 'id',
      clientSecret: 'secret',
      adminLogins: ['ann', 'bob'],
    });
    expect(() => loadConfig({ ...base, GITHUB_CLIENT_ID: 'id' })).toThrow(ConfigError);
    expect(() => loadConfig({ DATABASE_URL: DB, ...oauth })).toThrow(/SESSION_SECRET/);
    expect(() => loadConfig({ DATABASE_URL: DB, SESSION_SECRET: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, TURNSTILE_SECRET: 't' })).toThrow(/DEMO_API_KEY/);
    expect(() => loadConfig({ DATABASE_URL: DB, DEMO_API_KEY: 'gk_abc' })).toThrow(
      /SESSION_SECRET/,
    );
  });

  it('honours ADMIN_DEV_LOGIN only in development', () => {
    const base = { DATABASE_URL: DB, SESSION_SECRET: 's'.repeat(32), ADMIN_DEV_LOGIN: 'me' };
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).adminDevLogin).toBe('me');
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/development/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'test' })).toThrow(/development/);
  });

  it('parses the cache and guardrail settings and rejects bad values', () => {
    const config = loadConfig({
      DATABASE_URL: DB,
      PII_MASKING: 'off',
      INJECTION_ACTION: 'log',
      INJECTION_THRESHOLD: '0.5',
      SEMCACHE_EMBEDDING_MODEL: 'mock/mock-embed',
      CACHE_MAX_TEMPERATURE: '0',
    });
    expect(config).toMatchObject({
      piiMasking: false,
      injectionAction: 'log',
      injectionThreshold: 0.5,
      semcacheEmbeddingModel: 'mock/mock-embed',
      cacheMaxTemperature: 0,
    });
    expect(() => loadConfig({ DATABASE_URL: DB, PII_MASKING: 'maybe' })).toThrow(/PII_MASKING/);
    expect(() => loadConfig({ DATABASE_URL: DB, INJECTION_ACTION: 'drop' })).toThrow(
      /INJECTION_ACTION/,
    );
    expect(() => loadConfig({ DATABASE_URL: DB, SEMCACHE_THRESHOLD: '1.5' })).toThrow(
      /SEMCACHE_THRESHOLD/,
    );
  });

  it('coerces numeric strings', () => {
    const config = loadConfig({
      DATABASE_URL: DB,
      PORT: '9000',
      BODY_LIMIT_BYTES: '2048',
      LOG_LEVEL: 'debug',
    });
    expect(config.port).toBe(9000);
    expect(config.bodyLimitBytes).toBe(2048);
    expect(config.logLevel).toBe('debug');
  });

  it('reports every invalid variable together', () => {
    let error: unknown;
    try {
      loadConfig({
        DATABASE_URL: DB,
        PORT: 'abc',
        LOG_LEVEL: 'loud',
        BODY_LIMIT_BYTES: '10',
        NODE_ENV: 'staging',
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    for (const name of ['PORT', 'LOG_LEVEL', 'BODY_LIMIT_BYTES', 'NODE_ENV']) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain('HOST');
  });

  it.each(['SHUTDOWN_TIMEOUT_MS', 'READINESS_CHECK_TIMEOUT_MS'])(
    'caps %s at the Node timer maximum',
    (name) => {
      expect(() => loadConfig({ DATABASE_URL: DB, [name]: '2147483647' })).not.toThrow();
      expect(() => loadConfig({ DATABASE_URL: DB, [name]: '2147483648' })).toThrow(
        new RegExp(name),
      );
      expect(() => loadConfig({ DATABASE_URL: DB, [name]: '0' })).toThrow(new RegExp(name));
    },
  );

  it('rejects out-of-range ports and accepts 0 (OS-assigned, used by the compat harness)', () => {
    expect(loadConfig({ DATABASE_URL: DB, PORT: '0' }).port).toBe(0);
    expect(() => loadConfig({ DATABASE_URL: DB, PORT: '-1' })).toThrow(/PORT/);
    expect(() => loadConfig({ DATABASE_URL: DB, PORT: '70000' })).toThrow(/PORT/);
  });

  it('requires DATABASE_URL and accepts only postgres URLs', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'mysql://h/db' })).toThrow(/DATABASE_URL/);
    expect(loadConfig({ DATABASE_URL: 'postgresql://h/db?sslmode=require' }).databaseUrl).toContain(
      'sslmode=require',
    );
  });

  it.each([
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ])('parses MIGRATE_ON_BOOT=%s', (value, expected) => {
    expect(loadConfig({ DATABASE_URL: DB, MIGRATE_ON_BOOT: value }).migrateOnBoot).toBe(expected);
  });

  it.each(['yes', 'TRUE', 'ture', '2'])('rejects MIGRATE_ON_BOOT=%s', (value) => {
    expect(() => loadConfig({ DATABASE_URL: DB, MIGRATE_ON_BOOT: value })).toThrow(
      /MIGRATE_ON_BOOT/,
    );
  });

  it('requires ADMIN_TOKEN to be at least 32 characters when set', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, ADMIN_TOKEN: 'short' })).toThrow(/ADMIN_TOKEN/);
    const token = 'x'.repeat(32);
    expect(loadConfig({ DATABASE_URL: DB, ADMIN_TOKEN: token }).adminToken).toBe(token);
  });

  it('treats empty ADMIN_TOKEN and GROQ_API_KEY as unset (compose passes empty defaults)', () => {
    const config = loadConfig({ DATABASE_URL: DB, ADMIN_TOKEN: '', GROQ_API_KEY: '' });
    expect(config.adminToken).toBeUndefined();
    expect(config.providers).toEqual([]);
  });

  it('loadDatabaseConfig needs only the database settings', () => {
    expect(loadDatabaseConfig({ DATABASE_URL: DB, PORT: 'not-a-port' })).toEqual({
      databaseUrl: DB,
      databasePoolMax: 10,
      databaseStatementTimeoutMs: 5000,
    });
    expect(() => loadDatabaseConfig({})).toThrow(/DATABASE_URL/);
  });
});
