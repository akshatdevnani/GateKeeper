import { z } from 'zod';

// Node timers overflow (and fire after 1 ms) above 2^31 - 1.
const MAX_TIMER_MS = 2_147_483_647;

const httpUrl = z.url({ protocol: /^https?$/, hostname: z.regexes.hostname });

function modelList(fallback: string) {
  return z
    .string()
    .default(fallback)
    .transform((s) =>
      s
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0),
    )
    .refine((m) => m.length > 0, 'must list at least one model');
}

const timerMs = (fallback: number) =>
  z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(fallback);

const databaseShape = {
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, hostname: z.regexes.hostname }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: timerMs(5000),
};

const databaseSchema = z.object(databaseShape);

// Strict on purpose: a typo such as 	ure must not silently mean true or false.
const strictBoolean = z
  .enum(['true', 'false', '1', '0'], 'must be one of true, false, 1, 0')
  .transform((v) => v === 'true' || v === '1');

const configSchema = z.object({
  ...databaseShape,
  MIGRATE_ON_BOOT: strictBoolean.default(true),
  ADMIN_TOKEN: z.string().min(32).optional(),
  AUTH_CACHE_TTL_MS: timerMs(30_000),
  AUTH_NEGATIVE_CACHE_TTL_MS: timerMs(5000),
  AUTH_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(1_000_000).default(10_000),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  BODY_LIMIT_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(4 * 1024 * 1024),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(10_000),
  READINESS_CHECK_TIMEOUT_MS: z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(2000),
  UPSTREAM_HEADERS_TIMEOUT_MS: z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(30_000),
  UPSTREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(60_000),
  UPSTREAM_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(1).max(MAX_TIMER_MS).default(120_000),
  MOCK_BASE_URL: httpUrl.optional(),
  MOCK_API_KEY: z.string().min(1).optional(),
  MOCK_MODELS: modelList('mock-small,mock-large'),
  GROQ_API_KEY: z.string().min(1).optional(),
  GROQ_BASE_URL: httpUrl.default('https://api.groq.com/openai/v1'),
  GROQ_MODELS: modelList('openai/gpt-oss-20b,openai/gpt-oss-120b'),
  OLLAMA_BASE_URL: httpUrl.optional(),
  OLLAMA_MODELS: modelList('llama3.2'),
});

export interface ProviderSettings {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly models: readonly string[];
}

export interface DatabaseConfig {
  readonly databaseUrl: string;
  readonly databasePoolMax: number;
  readonly databaseStatementTimeoutMs: number;
}

export interface Config extends DatabaseConfig {
  readonly migrateOnBoot: boolean;
  /** When undefined, every /admin/* route answers 404. */
  readonly adminToken: string | undefined;
  readonly authCacheTtlMs: number;
  readonly authNegativeCacheTtlMs: number;
  readonly authCacheMaxEntries: number;
  readonly host: string;
  readonly port: number;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly bodyLimitBytes: number;
  readonly shutdownTimeoutMs: number;
  readonly readinessCheckTimeoutMs: number;
  readonly upstreamHeadersTimeoutMs: number;
  readonly upstreamIdleTimeoutMs: number;
  readonly upstreamTotalTimeoutMs: number;
  /** Only providers whose required settings are present. */
  readonly providers: readonly ProviderSettings[];
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

function parseEnv<S extends z.ZodObject>(schema: S, env: NodeJS.ProcessEnv): z.output<S> {
  // Treat empty strings as unset so `PORT=` falls back to the default.
  const cleaned: Record<string, string | undefined> = {};
  for (const key of Object.keys(schema.shape)) {
    const value = env[key];
    cleaned[key] = value === '' ? undefined : value;
  }
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`),
    );
  }
  return result.data;
}

/** The database settings alone, for the CLIs, which must not require provider settings. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const e = parseEnv(databaseSchema, env);
  return {
    databaseUrl: e.DATABASE_URL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    databaseStatementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = parseEnv(configSchema, env);
  const providers: ProviderSettings[] = [];
  if (e.MOCK_BASE_URL) {
    providers.push({
      id: 'mock',
      baseUrl: e.MOCK_BASE_URL,
      apiKey: e.MOCK_API_KEY,
      models: e.MOCK_MODELS,
    });
  }
  if (e.GROQ_API_KEY) {
    providers.push({
      id: 'groq',
      baseUrl: e.GROQ_BASE_URL,
      apiKey: e.GROQ_API_KEY,
      models: e.GROQ_MODELS,
    });
  }
  if (e.OLLAMA_BASE_URL) {
    providers.push({
      id: 'ollama',
      baseUrl: e.OLLAMA_BASE_URL,
      apiKey: undefined,
      models: e.OLLAMA_MODELS,
    });
  }
  return Object.freeze({
    databaseUrl: e.DATABASE_URL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    databaseStatementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
    migrateOnBoot: e.MIGRATE_ON_BOOT,
    adminToken: e.ADMIN_TOKEN,
    authCacheTtlMs: e.AUTH_CACHE_TTL_MS,
    authNegativeCacheTtlMs: e.AUTH_NEGATIVE_CACHE_TTL_MS,
    authCacheMaxEntries: e.AUTH_CACHE_MAX_ENTRIES,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    nodeEnv: e.NODE_ENV,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    shutdownTimeoutMs: e.SHUTDOWN_TIMEOUT_MS,
    readinessCheckTimeoutMs: e.READINESS_CHECK_TIMEOUT_MS,
    upstreamHeadersTimeoutMs: e.UPSTREAM_HEADERS_TIMEOUT_MS,
    upstreamIdleTimeoutMs: e.UPSTREAM_IDLE_TIMEOUT_MS,
    upstreamTotalTimeoutMs: e.UPSTREAM_TOTAL_TIMEOUT_MS,
    providers: Object.freeze(providers),
  });
}
