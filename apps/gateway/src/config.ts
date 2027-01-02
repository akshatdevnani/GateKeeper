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
  GEMINI_NATIVE_BASE_URL: httpUrl.default('https://generativelanguage.googleapis.com/v1beta'),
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
  SEMCACHE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.95),
  SEMCACHE_EMBED_TIMEOUT_MS: timerMs(1000),
  SEMCACHE_LOOKUP_TIMEOUT_MS: timerMs(100),
  SEMCACHE_VERIFIER_MODEL: z.string().min(1).optional(),
  SEMCACHE_VERIFIER_TIMEOUT_MS: timerMs(1500),
  SEMCACHE_VERIFIER_REASONING_EFFORT: z.string().min(1).optional(),
  SEMCACHE_TTL_S: z.coerce.number().int().min(1).max(31_536_000).default(604_800),
  PII_MASKING: z.enum(['on', 'off']).default('on'),
  INJECTION_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  INJECTION_ACTION: z.enum(['block', 'log']).default('block'),
  // Dashboard login (ADR-044). The GitHub trio is all-or-none and needs SESSION_SECRET and DASHBOARD_URL.
  SESSION_SECRET: z.string().min(32).optional(),
  DASHBOARD_URL: httpUrl.optional(),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  ADMIN_GITHUB_LOGINS: z.string().min(1).optional(),
  ADMIN_DEV_LOGIN: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'must look like a GitHub login')
    .optional(),
  // Public playground (ADR-046).
  DEMO_API_KEY: z
    .string()
    .regex(/^gk_\S+$/, 'must be a gk_ API key')
    .optional(),
  TURNSTILE_SECRET: z.string().min(1).optional(),
  PLAYGROUND_IP_RPM: z.coerce.number().int().min(1).max(100_000).default(10),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
});

type ConfigEnv = z.output<typeof configSchema>;

/** Cross-field rules: all-or-none groups and settings that only make sense together. */
function checkGroups(e: ConfigEnv): string[] {
  const issues: string[] = [];
  const oauth = [
    ['GITHUB_CLIENT_ID', e.GITHUB_CLIENT_ID],
    ['GITHUB_CLIENT_SECRET', e.GITHUB_CLIENT_SECRET],
    ['ADMIN_GITHUB_LOGINS', e.ADMIN_GITHUB_LOGINS],
  ] as const;
  const set = oauth.filter(([, v]) => v !== undefined);
  if (set.length > 0 && set.length < oauth.length) {
    const missing = oauth.filter(([, v]) => v === undefined).map(([k]) => k);
    issues.push(`GitHub login is all-or-none: also set ${missing.join(', ')}`);
  }
  if (set.length > 0) {
    if (e.SESSION_SECRET === undefined) issues.push('SESSION_SECRET: required for GitHub login');
    if (e.DASHBOARD_URL === undefined) issues.push('DASHBOARD_URL: required for GitHub login');
  }
  if (e.ADMIN_DEV_LOGIN !== undefined) {
    if (e.NODE_ENV !== 'development') {
      issues.push('ADMIN_DEV_LOGIN: only allowed when NODE_ENV=development');
    }
    if (e.SESSION_SECRET === undefined) issues.push('SESSION_SECRET: required for ADMIN_DEV_LOGIN');
  }
  if (e.DEMO_API_KEY !== undefined && e.SESSION_SECRET === undefined) {
    issues.push('SESSION_SECRET: required for the playground (DEMO_API_KEY)');
  }
  if (e.TURNSTILE_SECRET !== undefined && e.DEMO_API_KEY === undefined) {
    issues.push('TURNSTILE_SECRET: only meaningful with DEMO_API_KEY');
  }
  return issues;
}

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
  /** Native Gemini API base, used for the semantic-cache embedder's SEMANTIC_SIMILARITY task type (ADR-047). */
  readonly geminiNativeBaseUrl: string;
  readonly semcacheThreshold: number;
  readonly semcacheEmbedTimeoutMs: number;
  readonly semcacheLookupTimeoutMs: number;
  /** Public id of the chat model that verifies semantic candidates (ADR-048); undefined = built-in default. */
  readonly semcacheVerifierModel: string | undefined;
  readonly semcacheVerifierTimeoutMs: number;
  /** Extra `reasoning_effort` sent to the verifier model; undefined = built-in default's value. */
  readonly semcacheVerifierReasoningEffort: string | undefined;
  readonly semcacheTtlS: number;
  readonly piiMasking: boolean;
  readonly injectionThreshold: number;
  readonly injectionAction: 'block' | 'log';
  /** HMAC key for the session and playground cookies; undefined = cookie features are off. */
  readonly sessionSecret: string | undefined;
  /** Where the dashboard lives: post-login redirect target and the only accepted browser Origin. */
  readonly dashboardUrl: string | undefined;
  /** GitHub OAuth login; undefined = /api/auth/login and /callback answer 404. */
  readonly oauth:
    | {
        readonly clientId: string;
        readonly clientSecret: string;
        /** Lower-cased GitHub logins allowed to use the admin pages. */
        readonly adminLogins: readonly string[];
      }
    | undefined;
  /** Local development only (rejected elsewhere): /api/auth/login signs this user in, no GitHub. */
  readonly adminDevLogin: string | undefined;
  /** Key of the public demo tenant; it never leaves the server. Undefined = no playground. */
  readonly demoApiKey: string | undefined;
  /** Cloudflare Turnstile secret; unset outside production = the check is skipped with a warning. */
  readonly turnstileSecret: string | undefined;
  readonly playgroundIpRpm: number;
  /** Reverse proxies in front of the gateway whose X-Forwarded-For hop to trust; 0 = none. */
  readonly trustProxyHops: number;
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
  const groupIssues = checkGroups(e);
  if (groupIssues.length > 0) throw new ConfigError(groupIssues);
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
    geminiNativeBaseUrl: e.GEMINI_NATIVE_BASE_URL,
    semcacheThreshold: e.SEMCACHE_THRESHOLD,
    semcacheEmbedTimeoutMs: e.SEMCACHE_EMBED_TIMEOUT_MS,
    semcacheLookupTimeoutMs: e.SEMCACHE_LOOKUP_TIMEOUT_MS,
    semcacheVerifierModel: e.SEMCACHE_VERIFIER_MODEL,
    semcacheVerifierTimeoutMs: e.SEMCACHE_VERIFIER_TIMEOUT_MS,
    semcacheVerifierReasoningEffort: e.SEMCACHE_VERIFIER_REASONING_EFFORT,
    semcacheTtlS: e.SEMCACHE_TTL_S,
    piiMasking: e.PII_MASKING === 'on',
    injectionThreshold: e.INJECTION_THRESHOLD,
    injectionAction: e.INJECTION_ACTION,
    sessionSecret: e.SESSION_SECRET,
    dashboardUrl: e.DASHBOARD_URL,
    oauth:
      e.GITHUB_CLIENT_ID !== undefined &&
      e.GITHUB_CLIENT_SECRET !== undefined &&
      e.ADMIN_GITHUB_LOGINS !== undefined
        ? Object.freeze({
            clientId: e.GITHUB_CLIENT_ID,
            clientSecret: e.GITHUB_CLIENT_SECRET,
            adminLogins: Object.freeze(
              e.ADMIN_GITHUB_LOGINS.split(',')
                .map((l) => l.trim().toLowerCase())
                .filter((l) => l.length > 0),
            ),
          })
        : undefined,
    adminDevLogin: e.ADMIN_DEV_LOGIN,
    demoApiKey: e.DEMO_API_KEY,
    turnstileSecret: e.TURNSTILE_SECRET,
    playgroundIpRpm: e.PLAYGROUND_IP_RPM,
    trustProxyHops: e.TRUST_PROXY_HOPS,
  });
}
