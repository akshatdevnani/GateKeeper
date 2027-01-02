import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExactCache, SemanticCache, exactKey } from './index.ts';
import type { CacheEntry } from './index.ts';

const REDIS_URL = process.env['TEST_REDIS_URL'] || 'redis://127.0.0.1:16379/15';
const DATABASE_URL =
  process.env['TEST_DATABASE_URL'] || 'postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper';
const MIGRATIONS = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));

async function probeRedis(): Promise<Redis | null> {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    connectTimeout: 1500,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return null;
  }
}

async function probePostgres(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1500 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const redis = await probeRedis();
if (!redis) {
  console.warn(
    `[semcache] SKIPPING Redis integration tests: cannot reach ${REDIS_URL}. Start it with \`docker compose up -d --wait postgres redis\`.`,
  );
}
const pgUp = await probePostgres();
if (!pgUp) {
  console.warn(
    `[semcache] SKIPPING Postgres integration tests: cannot reach TEST_DATABASE_URL. Start it with \`docker compose up -d --wait postgres redis\`.`,
  );
}

const entry = (content = 'Four.'): CacheEntry => ({
  v: 1,
  model: 'm',
  content,
  finish_reason: 'stop',
  usage: { prompt_tokens: 3, completion_tokens: 1 },
  provider: 'groq',
  public_model: 'groq/m',
});

describe.skipIf(!redis)('ExactCache (Redis)', () => {
  const tenant = `semcache-test-${randomBytes(4).toString('hex')}`;
  const written: string[] = [];
  const hash = (n: string) => `${n}${randomBytes(4).toString('hex')}`;
  const track = (h: string) => {
    written.push(exactKey(tenant, h));
    return h;
  };

  afterAll(async () => {
    if (!redis) return;
    if (written.length > 0) await redis.del(...written);
    redis.disconnect();
  });

  it('round-trips an entry with a TTL', async () => {
    if (!redis) return;
    const cache = new ExactCache(redis, { ttlSeconds: 60 });
    const h = track(hash('a'));
    expect(await cache.get(tenant, h)).toBeNull();
    expect(await cache.set(tenant, h, entry())).toBe(true);
    expect(await cache.get(tenant, h)).toEqual(entry());
    const ttl = await redis.ttl(exactKey(tenant, h));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('never shares entries across tenants', async () => {
    if (!redis) return;
    const cache = new ExactCache(redis);
    const h = track(hash('b'));
    await cache.set(tenant, h, entry());
    expect(await cache.get(`${tenant}-other`, h)).toBeNull();
  });

  it('skips oversized entries and treats invalid stored values as a miss', async () => {
    if (!redis) return;
    const cache = new ExactCache(redis, { maxBytes: 100 });
    const big = track(hash('c'));
    expect(await cache.set(tenant, big, entry('x'.repeat(500)))).toBe(false);
    expect(await cache.get(tenant, big)).toBeNull();

    const bad = track(hash('d'));
    await redis.set(exactKey(tenant, bad), '{not json', 'EX', 60);
    expect(await cache.get(tenant, bad)).toBeNull();
    const wrong = track(hash('e'));
    await redis.set(exactKey(tenant, wrong), JSON.stringify({ v: 2 }), 'EX', 60);
    expect(await cache.get(tenant, wrong)).toBeNull();
  });

  it('degrades to a miss when Redis fails', async () => {
    const broken = new ExactCache({
      get: () => Promise.reject(new Error('down')),
      set: () => Promise.reject(new Error('down')),
    });
    expect(await broken.get('t', 'h')).toBeNull();
    expect(await broken.set('t', 'h', entry())).toBe(false);
  });
});

/** Unit vector in the plane of `axis` and `axis + 400`; different axes are orthogonal: cos(angle to axis 0) = 1 / sqrt(1 + a^2) to vec(0, axis). */
function vec(a: number, axis = 1): number[] {
  const v = Array.from({ length: 768 }, () => 0);
  v[axis] = 1;
  v[axis + 400] = a;
  return v;
}

const CTX = 'ab'.repeat(32);
const CTX2 = 'cd'.repeat(32);

describe.skipIf(!pgUp)('SemanticCache (Postgres + pgvector)', () => {
  const dbName = `gk_test_semcache_${randomBytes(6).toString('hex')}`;
  let pool: pg.Pool;
  let cache: SemanticCache;
  let tenantA = '';
  let tenantB = '';

  const key = (tenantId: string, embedding: number[], extra: Partial<{ ctx: string }> = {}) => ({
    tenantId,
    model: 'groq/m',
    contextHash: extra.ctx ?? CTX,
    embeddingModel: 'fake-embed',
    embedding,
  });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const url = new URL(DATABASE_URL);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({
      connectionString: url.toString(),
      max: 4,
      options: '-c enable_seqscan=off',
    });
    const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      await pool.query((await readFile(`${MIGRATIONS}${file}`, 'utf8')).replaceAll('\r\n', '\n'));
    }
    cache = new SemanticCache(pool);
    const tenants = await pool.query<{ id: string }>(
      `INSERT INTO tenants (name, plan, monthly_budget_micros)
       VALUES ('a', 'free', 0), ('b', 'free', 0) RETURNING id`,
    );
    tenantA = tenants.rows[0]?.id ?? '';
    tenantB = tenants.rows[1]?.id ?? '';
  });

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  it('finds an entry above the threshold and misses below it', async () => {
    const id = await cache.insert({ ...key(tenantA, vec(0.1, 2)), entry: entry('near') });
    const hit = await cache.lookup({ ...key(tenantA, vec(0.12, 2)), threshold: 0.95 });
    expect(hit?.id).toBe(id);
    expect(hit?.entry.content).toBe('near');
    expect(hit?.similarity).toBeGreaterThan(0.99);
    expect(await cache.lookup({ ...key(tenantA, vec(5, 2)), threshold: 0.95 })).toBeNull();
  });

  it('nearest() reports a below-threshold row without its response, and null for an empty scope', async () => {
    const id = await cache.insert({ ...key(tenantA, vec(0.1, 7)), entry: entry('far-away') });
    const far = await cache.nearest({ ...key(tenantA, vec(5, 7)), threshold: 0.99 });
    expect(far).toMatchObject({ id, entry: null, aboveThreshold: false });
    expect(far?.similarity).toBeLessThan(0.99);
    const close = await cache.nearest({ ...key(tenantA, vec(0.1, 7)), threshold: 0.99 });
    expect(close).toMatchObject({ id, aboveThreshold: true });
    expect(close?.entry?.content).toBe('far-away');
    expect(await cache.nearest({ ...key(tenantB, vec(0.1, 7)), threshold: 0.99 })).toBeNull();
  });

  it('stores the prompt text and returns it from nearest(); rows without one give null', async () => {
    await cache.insert({
      ...key(tenantA, vec(0.1, 9)),
      entry: entry('with-text'),
      promptText: 'what is the capital of france',
    });
    const withText = await cache.nearest({ ...key(tenantA, vec(0.1, 9)), threshold: 0.95 });
    expect(withText?.promptText).toBe('what is the capital of france');
    await cache.insert({ ...key(tenantA, vec(0.1, 11)), entry: entry('no-text') });
    const noText = await cache.nearest({ ...key(tenantA, vec(0.1, 11)), threshold: 0.95 });
    expect(noText).toMatchObject({ aboveThreshold: true, promptText: null });
  });

  it('filters by tenant, model, context hash and embedding model', async () => {
    await cache.insert({ ...key(tenantA, vec(0.1, 3)), entry: entry('scoped') });
    const q = { ...key(tenantA, vec(0.1, 3)), threshold: 0.95 };
    expect((await cache.lookup(q))?.entry.content).toBe('scoped');
    expect(await cache.lookup({ ...q, tenantId: tenantB })).toBeNull();
    expect(await cache.lookup({ ...q, model: 'groq/other' })).toBeNull();
    expect(await cache.lookup({ ...q, contextHash: CTX2 })).toBeNull();
    expect(await cache.lookup({ ...q, embeddingModel: 'other' })).toBeNull();
  });

  it('records hits, honours expiry and purges expired rows', async () => {
    const live = await cache.insert({ ...key(tenantA, vec(0.1, 4)), entry: entry('live') });
    await cache.recordHit(live);
    await cache.recordHit(live);
    const hits = await pool.query<{ hits: number }>(
      'SELECT hits FROM semantic_cache WHERE id = $1',
      [live],
    );
    expect(hits.rows[0]?.hits).toBe(2);

    await cache.insert({
      ...key(tenantA, vec(0.1, 5)),
      entry: entry('old'),
      ttlSeconds: -60,
    });
    expect(await cache.lookup({ ...key(tenantA, vec(0.1, 5)), threshold: 0.95 })).toBeNull();
    expect(await cache.purgeExpired(100)).toBeGreaterThanOrEqual(1);
    expect(await cache.purgeExpired(100)).toBe(0);
  });

  it('rejects embeddings that are not 768-dimensional', async () => {
    await expect(cache.insert({ ...key(tenantA, [1, 2, 3]), entry: entry() })).rejects.toThrow(
      RangeError,
    );
    await expect(cache.lookup({ ...key(tenantA, [1, 2, 3]), threshold: 0.9 })).rejects.toThrow(
      RangeError,
    );
  });

  it('HNSW filter pitfall: 300 nearer rows of another tenant do not hide this tenant\u2019s match', async () => {
    const rows: string[] = [];
    const params: unknown[] = [];
    // Tenant B: 300 rows almost identical to the query (axis 6, tiny offsets).
    for (let i = 0; i < 300; i++) {
      params.push(`[${vec(0.001 * (i + 1), 6).join(',')}]`);
      rows.push(
        `($1, 'groq/m', decode('${CTX}', 'hex'), 'fake-embed', $${i + 2}::vector, '${JSON.stringify(entry('B'))}', now() + interval '1 hour')`,
      );
    }
    await pool.query(
      `INSERT INTO semantic_cache (tenant_id, model, context_hash, embedding_model, embedding, response, expires_at)
       VALUES ${rows.join(',')}`,
      [tenantB, ...params],
    );
    // Tenant A: one row at cosine ~0.98 from the query, farther than every B row.
    await cache.insert({ ...key(tenantA, vec(0.2, 6)), entry: entry('A') });
    // Leave the HNSW index as the only access path, as it is once a real table is large.
    await pool.query('DROP INDEX semantic_cache_scope_idx');
    await pool.query('DROP INDEX semantic_cache_expires_idx');
    await pool.query('ANALYZE semantic_cache');
    const query = vec(0, 6);
    const hit = await cache.lookup({ ...key(tenantA, query), threshold: 0.95 });
    expect(hit?.entry.content).toBe('A');
    expect(hit?.similarity).toBeGreaterThan(0.97);
    const hitB = await cache.lookup({ ...key(tenantB, query), threshold: 0.95 });
    expect(hitB?.entry.content).toBe('B');
  });

  it('SET LOCAL settings do not leak into the pool', async () => {
    await cache.lookup({ ...key(tenantA, vec(0.1, 2)), threshold: 0.95 });
    const res = await pool.query<{ ef: string }>(`SELECT current_setting('hnsw.ef_search') AS ef`);
    expect(res.rows[0]?.ef).toBe('40');
  });
});
