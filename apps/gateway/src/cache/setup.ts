/**
 * Builds the cache stage from the gateway's existing connections: the exact cache rides on the
 * limiter's Redis client, the semantic cache on the Postgres pool, and the embedder on the
 * catalogue's embedding model. Anything that is missing simply turns that cache off.
 */
import { ExactCache, SemanticCache } from '@gatekeeper/semcache';
import type { PgPoolLike } from '@gatekeeper/semcache';
import type { Catalogue } from '../catalogue.ts';
import type { Config } from '../config.ts';
import type { Limits } from '../limits/limits.ts';
import { createEmbedder } from './embedder.ts';
import { createCacheStage } from './stage.ts';
import type { CacheLogger, CacheStage } from './stage.ts';

const DEFAULT_EMBEDDING_MODEL = 'gemini/gemini-embedding-001';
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
  const embedder = model?.kind === 'embedding' ? createEmbedder(model) : undefined;

  const stage = createCacheStage({
    exact,
    semantic:
      semantic && lookups
        ? {
            lookup: (input) => lookups.lookup(input),
            insert: (input) => semantic.insert(input),
            recordHit: (id) => semantic.recordHit(id),
          }
        : undefined,
    embedder,
    redisHealthy: () => limits.state() === 'ok',
    maxTemperature: config.cacheMaxTemperature,
    threshold: config.semcacheThreshold,
    embedTimeoutMs: config.semcacheEmbedTimeoutMs,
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
