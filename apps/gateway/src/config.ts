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

// Embedding model lists may be empty (a provider with no embeddings simply lists none).
function optionalModelList(fallback: string) {
  return z
    .string()
    .default(fallback)
    .transform((s) =>
      s
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0),
    );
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
  MOCK_EMBEDDING_MODELS: optionalModelList('mock-embed'),
  MOCKB_BASE_URL: httpUrl.optional(),
  MOCKB_API_KEY: z.string().min(1).optional(),
  MOCKB_MODELS: modelList('mock-small,mock-large'),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_BASE_URL: httpUrl.default('https://generativelanguage.googleapis.com/v1beta/openai/'),
  GEMINI_MODELS: modelList('gemini-3.1-flash-lite,gemini-3.8-flash'),
  GEMINI_EMBEDDING_MODELS: optionalModelList('gemini-embedding-001'),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_BASE_URL: httpUrl.default('https://api.anthropic.com'),
  ANTHROPIC_MODELS: modelList('claude-haiku-5-5,claude-sonnet-5-6'),
  OLLAMA_EMBEDDING_MODELS: optionalModelList('nomic-embed-text'),
  UPSTREAM_DEADLINE_MS: timerMs(60_000),
  RETRY_MAX: z.coerce.number().int().min(0).max(10).default(2),
  RETRY_BASE_MS: timerMs(200),
  RETRY_CAP_MS: timerMs(2000),
  BREAKER_FAILURES: z.coerce.number().int().min(1).max(1000).default(5),
  BREAKER_WINDOW_MS: timerMs(30_000),
  BREAKER_COOLDOWN_MS: timerMs(15_000),
  REDIS_URL: z.url({ protocol: /^rediss?$/, hostname: z.regexes.hostname }).optional(),
  REDIS_COMMAND_TIMEOUT_MS: timerMs(100),
  GATEWAY_REPLICAS: z.coerce.number().int().min(1).max(1000).default(1),
  CACHE_EXACT_TTL_S: z.coerce.number().int().min(1).max(31_536_000).default(86_400),
  CACHE_MAX_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  CACHE_MAX_ENTRY_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(65_536),
  SEMCACHE_EMBEDDING_MODEL: z.string().min(1).optional(),
  SEMCACHE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.92),
  SEMCACHE_EMBED_TIMEOUT_MS: timerMs(1000),
  SEMCACHE_LOOKUP_TIMEOUT_MS: timerMs(100),
  SEMCACHE_TTL_S: z.coerce.number().int().min(1).max(31_536_000).default(604_800),
  PII_MASKING: z.enum(['on', 'off']).default('on'),
  INJECTION_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  INJECTION_ACTION: z.enum(['block', 'log']).default('block'),
});

export interface ProviderSettings {
  readonly id: string;
  /** Wire protocol: OpenAI-compatible passthrough, or the native Anthropic Messages API. */
  readonly protocol: 'openai' | 'anthropic';
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly models: readonly string[];
  /** Upstream names of the embedding models this provider serves (may be empty). */
  readonly embeddingModels: readonly string[];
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
  /** Overall budget for starting attempts across retries and fallbacks, per request. */
  readonly upstreamDeadlineMs: number;
  readonly retry: { readonly maxRetries: number; readonly baseMs: number; readonly capMs: number };
  readonly breaker: {
    readonly failureThreshold: number;
    readonly windowMs: number;
    readonly cooldownMs: number;
  };
  /** Only providers whose required settings are present. */
  readonly providers: readonly ProviderSettings[];
  /** Absent = local mode: limits are enforced in memory only (per replica, ADR-009). */
  readonly redisUrl: string | undefined;
  readonly redisCommandTimeoutMs: number;
  /** Expected replica count; the degraded local bucket gets rpm / replicas. */
  readonly gatewayReplicas: number;
  readonly cacheExactTtlS: number;
  /** Highest request temperature whose response may be cached. */
  readonly cacheMaxTemperature: number;
  readonly cacheMaxEntryBytes: number;
  /**
   * Public id of the embedding model for the semantic cache; undefined = the default
   * (`gemini/gemini-embedding-001`) when the catalogue has it, otherwise semantic cache off.
   */
  readonly semcacheEmbeddingModel: string | undefined;
  readonly semcacheThreshold: number;
  readonly semcacheEmbedTimeoutMs: number;
  readonly semcacheLookupTimeoutMs: number;
  readonly semcacheTtlS: number;
  readonly piiMasking: boolean;
  readonly injectionThreshold: number;
  readonly injectionAction: 'block' | 'log';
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
      protocol: 'openai',
      baseUrl: e.MOCK_BASE_URL,
      apiKey: e.MOCK_API_KEY,
      models: e.MOCK_MODELS,
      embeddingModels: e.MOCK_EMBEDDING_MODELS,
    });
  }
  if (e.MOCKB_BASE_URL) {
    providers.push({
      id: 'mockb',
      protocol: 'openai',
      baseUrl: e.MOCKB_BASE_URL,
      apiKey: e.MOCKB_API_KEY,
      models: e.MOCKB_MODELS,
      embeddingModels: [],
    });
  }
  if (e.GROQ_API_KEY) {
    providers.push({
      id: 'groq',
      protocol: 'openai',
      baseUrl: e.GROQ_BASE_URL,
      apiKey: e.GROQ_API_KEY,
      models: e.GROQ_MODELS,
      embeddingModels: [],
    });
  }
  if (e.GEMINI_API_KEY) {
    providers.push({
      id: 'gemini',
      protocol: 'openai',
      baseUrl: e.GEMINI_BASE_URL,
      apiKey: e.GEMINI_API_KEY,
      models: e.GEMINI_MODELS,
      embeddingModels: e.GEMINI_EMBEDDING_MODELS,
    });
  }
  if (e.ANTHROPIC_API_KEY) {
    providers.push({
      id: 'anthropic',
      protocol: 'anthropic',
      baseUrl: e.ANTHROPIC_BASE_URL,
      apiKey: e.ANTHROPIC_API_KEY,
      models: e.ANTHROPIC_MODELS,
      embeddingModels: [],
    });
  }
  if (e.OLLAMA_BASE_URL) {
    providers.push({
      id: 'ollama',
      protocol: 'openai',
      baseUrl: e.OLLAMA_BASE_URL,
      apiKey: undefined,
      models: e.OLLAMA_MODELS,
      embeddingModels: e.OLLAMA_EMBEDDING_MODELS,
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
    upstreamDeadlineMs: e.UPSTREAM_DEADLINE_MS,
    retry: Object.freeze({
      maxRetries: e.RETRY_MAX,
      baseMs: e.RETRY_BASE_MS,
      capMs: e.RETRY_CAP_MS,
    }),
    breaker: Object.freeze({
      failureThreshold: e.BREAKER_FAILURES,
      windowMs: e.BREAKER_WINDOW_MS,
      cooldownMs: e.BREAKER_COOLDOWN_MS,
    }),
    providers: Object.freeze(providers),
    redisUrl: e.REDIS_URL,
    redisCommandTimeoutMs: e.REDIS_COMMAND_TIMEOUT_MS,
    gatewayReplicas: e.GATEWAY_REPLICAS,
    cacheExactTtlS: e.CACHE_EXACT_TTL_S,
    cacheMaxTemperature: e.CACHE_MAX_TEMPERATURE,
    cacheMaxEntryBytes: e.CACHE_MAX_ENTRY_BYTES,
    semcacheEmbeddingModel: e.SEMCACHE_EMBEDDING_MODEL,
    semcacheThreshold: e.SEMCACHE_THRESHOLD,
    semcacheEmbedTimeoutMs: e.SEMCACHE_EMBED_TIMEOUT_MS,
    semcacheLookupTimeoutMs: e.SEMCACHE_LOOKUP_TIMEOUT_MS,
    semcacheTtlS: e.SEMCACHE_TTL_S,
    piiMasking: e.PII_MASKING === 'on',
    injectionThreshold: e.INJECTION_THRESHOLD,
    injectionAction: e.INJECTION_ACTION,
  });
}
