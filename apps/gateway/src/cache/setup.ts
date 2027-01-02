/**
 * Builds the cache stage from the gateway's existing connections: the exact cache rides on the
 * limiter's Redis client, the semantic cache on the Postgres pool, and the embedder on the
 * catalogue's embedding model. Anything that is missing simply turns that cache off.
 */
import { ExactCache, SemanticCache } from '@gatekeeper/semcache';
import type { PgPoolLike } from '@gatekeeper/semcache';
import type { Catalogue, ResolvedModel } from '../catalogue.ts';
import type { Config } from '../config.ts';
import type { Limits } from '../limits/limits.ts';
import { createEmbedder } from './embedder.ts';
import { createCacheStage } from './stage.ts';
import type { CacheLogger, CacheStage } from './stage.ts';
import { createVerifier } from './verifier.ts';

const DEFAULT_EMBEDDING_MODEL = 'gemini/gemini-embedding-001';
// Measured in packages/semcache/eval (ADR-048): 0 wrong hits after the judge, p50 149 ms.
const DEFAULT_VERIFIER_MODEL = 'groq/qwen/qwen3.8-27b';
const DEFAULT_VERIFIER_EFFORT = 'none';
const PURGE_BATCH = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CacheSetup {
  stage: CacheStage;
  /** Starts the daily purge of expired semantic rows; returns its stopper. */
  startPurge(): () => void;
}

/**
 * Wraps a pool for the lookup path only: each lookup transaction gets a `statement_timeout`, and
 * a connection that took longer than the deadline is destroyed instead of returned to the pool.
 */
export function timeboxedPool(pool: PgPoolLike, ms: number): PgPoolLike {
  return {
    query: (text, values) => pool.query(text, values),
    async connect() {
      const client = await pool.connect();
      const started = Date.now();
      return {
        async query(text, values) {
          const res = await client.query(text, values);
          if (text === 'BEGIN')
            await client.query(`SET LOCAL statement_timeout = ${Math.floor(ms)}`);
          return res;
        },
        release() {
          const slow = Date.now() - started > ms;
          (client as { release(err?: Error): void }).release(
            slow ? new Error('slow semantic lookup; discarding the connection') : undefined,
          );
        },
      };
    },
  };
}

/**
 * The verifier is an internal model: it rides on an enabled provider's adapter but is never added
 * to the public catalogue, so clients cannot call it and routing/fallback never pick it (and its
 * free-tier quota is not spent on chat traffic). A listed chat model is used as is.
 */
export function resolveInternalChatModel(
  catalogue: Catalogue,
  publicId: string,
): ResolvedModel | undefined {
  const listed = catalogue.resolve(publicId);
  if (listed) return listed.kind === 'chat' ? listed : undefined;
  const slash = publicId.indexOf('/');
  const providerId = publicId.slice(0, slash);
  const upstreamModel = publicId.slice(slash + 1);
  if (slash <= 0 || upstreamModel === '') return undefined;
  const sibling = catalogue.list().find((m) => m.provider.id === providerId);
  if (!sibling) return undefined;
  return {
    ...sibling,
    upstreamModel,
    publicId,
    kind: 'chat',
    tier: 'small',
    capabilities: { tools: false, json: false, vision: false },
  };
}

export function setupCache(
  config: Config,
  catalogue: Catalogue,
  limits: Limits,
  pool: PgPoolLike | undefined,
  log: CacheLogger & { error(obj: object, msg: string): void },
): CacheSetup {
  const exact = limits.redis
    ? new ExactCache(limits.redis, {
        ttlSeconds: config.cacheExactTtlS,
        maxBytes: config.cacheMaxEntryBytes,
      })
    : undefined;
  const semantic = pool ? new SemanticCache(pool, { ttlSeconds: config.semcacheTtlS }) : undefined;
  const lookups = pool
    ? new SemanticCache(timeboxedPool(pool, config.semcacheLookupTimeoutMs), {
        ttlSeconds: config.semcacheTtlS,
      })
    : undefined;
  const model = catalogue.resolve(config.semcacheEmbeddingModel ?? DEFAULT_EMBEDDING_MODEL);
  const embedder =
    model?.kind === 'embedding'
      ? createEmbedder(model, { geminiNativeBaseUrl: config.geminiNativeBaseUrl })
      : undefined;
  const verifierId = config.semcacheVerifierModel ?? DEFAULT_VERIFIER_MODEL;
  const verifierModel = resolveInternalChatModel(catalogue, verifierId);
  const verifier = verifierModel
    ? createVerifier(verifierModel, {
        reasoningEffort:
          config.semcacheVerifierReasoningEffort ??
          (verifierId === DEFAULT_VERIFIER_MODEL ? DEFAULT_VERIFIER_EFFORT : undefined),
      })
    : undefined;
  if (semantic && embedder && !verifier) {
    log.warn(
      { verifierModel: verifierId },
      'semantic cache verifier provider is not configured: every semantic candidate will be a miss (no_verifier)',
    );
  }

  const stage = createCacheStage({
    exact,
    semantic:
      semantic && lookups
        ? {
            nearest: (input) => lookups.nearest(input),
            insert: (input) => semantic.insert(input),
            recordHit: (id) => semantic.recordHit(id),
          }
        : undefined,
    embedder,
    redisHealthy: () => limits.state() === 'ok',
    maxTemperature: config.cacheMaxTemperature,
    threshold: config.semcacheThreshold,
    embedTimeoutMs: config.semcacheEmbedTimeoutMs,
    verifier,
    verifierTimeoutMs: config.semcacheVerifierTimeoutMs,
    lookupTimeoutMs: config.semcacheLookupTimeoutMs,
    log,
  });

  return {
    stage,
    startPurge() {
      if (!semantic) return () => undefined;
      const timer = setInterval(() => {
        semantic.purgeExpired(PURGE_BATCH).catch((err: unknown) => {
          log.error({ err }, 'failed to purge expired semantic cache rows');
        });
      }, DAY_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
