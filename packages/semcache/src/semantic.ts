import { CacheEntrySchema } from './entry.ts';
import type { CacheEntry } from './entry.ts';

/** Fixed embedding width (ADR-011). Changing the model's width means a new column and re-embedding. */
export const EMBEDDING_DIMENSIONS = 768;

/** The slice of a `pg` client that `SemanticCache` uses. */
export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}

/** A `pg.Pool`-like object. */
export interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  connect(): Promise<PgClientLike>;
}

export interface SemanticCacheOptions {
  /** Row lifetime; default 604800 (7 days). */
  ttlSeconds?: number;
  /** `hnsw.ef_search` for lookups; default 100. */
  efSearch?: number;
}

export interface SemanticKey {
  tenantId: string;
  /** Public model id the lookup is for (`candidates[0].publicId`). */
  model: string;
  /** Hex SHA-256 from `contextHash(body)`. */
  contextHash: string;
  embeddingModel: string;
  embedding: readonly number[];
}

export interface SemanticLookup extends SemanticKey {
  /** Minimum cosine similarity, e.g. 0.95. */
  threshold: number;
}

export interface SemanticInsert extends SemanticKey {
  entry: CacheEntry;
  /** Overrides the cache's default TTL. */
  ttlSeconds?: number;
  /** The exact text that was embedded; lets a verifier compare it with a new question. */
  promptText?: string;
}

export interface SemanticHit {
  id: string;
  similarity: number;
  entry: CacheEntry;
}

/** The nearest row of a scope, whether or not it passes the threshold. */
export interface SemanticNearest {
  id: string;
  /** Cosine similarity to the query. */
  similarity: number;
  /** The answer when similarity >= threshold and the stored response is valid; otherwise null. */
  entry: CacheEntry | null;
  /** True when the row passes the threshold (a null ntry then means a corrupt stored response). */
  aboveThreshold: boolean;
  /** The text that was embedded for this row; null for rows stored without it. */
  promptText: string | null;
}

/** pgvector text literal, e.g. `[0.1,0.2]`. Rejects wrong dimensions and non-finite numbers. */
export function toVectorLiteral(embedding: readonly number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new RangeError(
      `embedding must have ${EMBEDDING_DIMENSIONS} dimensions, got ${embedding.length}`,
    );
  }
  for (const x of embedding) {
    if (!Number.isFinite(x)) throw new RangeError('embedding contains a non-finite number');
  }
  return `[${embedding.join(',')}]`;
}

function hashBytes(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new RangeError('contextHash must be 64 hex characters');
  return Buffer.from(hex, 'hex');
}

/**
 * Candidates come from the HNSW index (filtered, iterative scan), are re-sorted exactly, and the
 * nearest one is returned, with its response only when it passes the threshold (so a miss never
 * ships or parses a response body). `MATERIALIZED` keeps the planner from merging the two levels.
 */
const LOOKUP_SQL = `
WITH candidates AS MATERIALIZED (
  SELECT id, response, prompt_text, embedding <=> $1::vector AS distance
  FROM semantic_cache
  WHERE tenant_id = $2 AND model = $3 AND context_hash = $4 AND embedding_model = $5
    AND expires_at > now()
  ORDER BY embedding <=> $1::vector
  LIMIT 10
)
SELECT id::text AS id, distance, (distance <= $6) AS passes, prompt_text,
       CASE WHEN distance <= $6 THEN response END AS response
FROM candidates ORDER BY distance + 0 LIMIT 1`;

/**
 * Semantic (embedding-similarity) response cache in Postgres + pgvector. Rows hold the embedding,
 * the response and optionally the embedded prompt text (the caller guarantees it is PII-free; the
 * gateway skips the semantic cache for PII prompts). Callers must scope every call by tenant.
 */
export class SemanticCache {
  readonly #pool: PgPoolLike;
  readonly #ttlSeconds: number;
  readonly #efSearch: number;

  constructor(pool: PgPoolLike, options: SemanticCacheOptions = {}) {
    this.#pool = pool;
    this.#ttlSeconds = options.ttlSeconds ?? 604_800;
    const ef = options.efSearch ?? 100;
    if (!Number.isInteger(ef) || ef < 1 || ef > 1000) throw new RangeError('efSearch out of range');
    this.#efSearch = ef;
  }

  /**
   * Nearest unexpired entry of the same tenant/model/context/embedding model with similarity
   * >= threshold, or null. Runs in a transaction so `SET LOCAL` settings cannot leak into the pool.
   */
  async lookup(input: SemanticLookup): Promise<SemanticHit | null> {
    const nearest = await this.nearest(input);
    if (!nearest?.entry) return null;
    return { id: nearest.id, similarity: nearest.similarity, entry: nearest.entry };
  }

  /**
   * Like `lookup`, but also reports the nearest row when it is below the threshold (similarity
   * only, `entry: null`), so callers can say how close a miss was. Null when the scope is empty.
   */
  async nearest(input: SemanticLookup): Promise<SemanticNearest | null> {
    const vector = toVectorLiteral(input.embedding);
    const hash = hashBytes(input.contextHash);
    // Tiny epsilon: 1 - threshold is not exactly representable in floating point.
    const maxDistance = 1 - input.threshold + 1e-9;
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
      await client.query(`SET LOCAL hnsw.ef_search = ${this.#efSearch}`);
      const res = await client.query(LOOKUP_SQL, [
        vector,
        input.tenantId,
        input.model,
        hash,
        input.embeddingModel,
        maxDistance,
      ]);
      await client.query('COMMIT');
      const row = res.rows[0];
      if (!row) return null;
      const similarity = 1 - Number(row['distance']);
      const aboveThreshold = row['passes'] === true;
      const entry = aboveThreshold ? CacheEntrySchema.safeParse(row['response']) : undefined;
      return {
        id: String(row['id']),
        similarity,
        entry: entry?.success ? entry.data : null,
        aboveThreshold,
        promptText: typeof row['prompt_text'] === 'string' ? row['prompt_text'] : null,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Stores an entry; returns the new row id. */
  async insert(input: SemanticInsert): Promise<string> {
    const vector = toVectorLiteral(input.embedding);
    const ttl = input.ttlSeconds ?? this.#ttlSeconds;
    const res = await this.#pool.query(
      `INSERT INTO semantic_cache
         (tenant_id, model, context_hash, embedding_model, embedding, response, expires_at, prompt_text)
       VALUES ($1, $2, $3, $4, $5::vector, $6::jsonb, now() + make_interval(secs => $7), $8)
       RETURNING id::text AS id`,
      [
        input.tenantId,
        input.model,
        hashBytes(input.contextHash),
        input.embeddingModel,
        vector,
        JSON.stringify(input.entry),
        ttl,
        input.promptText ?? null,
      ],
    );
    return String(res.rows[0]?.['id']);
  }

  /** Increments the hit counter of a row. */
  async recordHit(id: string): Promise<void> {
    await this.#pool.query('UPDATE semantic_cache SET hits = hits + 1 WHERE id = $1', [id]);
  }

  /** Deletes up to `limit` expired rows; returns how many were removed. */
  async purgeExpired(limit: number): Promise<number> {
    const res = await this.#pool.query(
      `WITH doomed AS (
         SELECT id FROM semantic_cache WHERE expires_at <= now() ORDER BY expires_at LIMIT $1
       ), gone AS (
         DELETE FROM semantic_cache WHERE id IN (SELECT id FROM doomed) RETURNING 1
       )
       SELECT count(*)::int AS n FROM gone`,
      [limit],
    );
    return Number(res.rows[0]?.['n'] ?? 0);
  }
}
