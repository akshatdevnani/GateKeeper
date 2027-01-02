import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensurePartitionsGuarded } from './database.ts';
import {
  DEFAULT_MIGRATIONS_DIR,
  MigrationError,
  checkSchemaCurrent,
  checksumOf,
  loadMigrationFiles,
  migrate,
} from './migrate.ts';
import { createKey, createTenant } from './repo.ts';
import { createTestDatabase } from './test-db.ts';
import type { TestDatabase } from './test-db.ts';

let db: TestDatabase;
// Unique per run, so concurrent test runs never delete each other's fixtures.
let scratchRoot: string;

beforeAll(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), 'gk-migrations-'));
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
  if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true });
});

async function scratchDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(scratchRoot, 'm-'));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

function expectedPartitionNames(): string[] {
  const now = new Date();
  return [0, 1, 2, 3].map((i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    return `usage_y${d.getUTCFullYear()}m${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

async function partitionNames(): Promise<string[]> {
  const res = await db.pool.query<{ relname: string }>(
    `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'usage'::regclass ORDER BY c.relname`,
  );
  return res.rows.map((r) => r.relname);
}

describe('migrations (real Postgres)', () => {
  it('reports pending versions before anything is applied', async () => {
    expect(await checkSchemaCurrent(db.pool)).toEqual({ pending: [1, 2, 3, 4, 5, 6] });
  });

  it('applies the initial schema once; a second run is a no-op', async () => {
    expect(await migrate(db.pool)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await migrate(db.pool)).toEqual([]);
    expect(await checkSchemaCurrent(db.pool)).toEqual({ pending: [] });
    const tables = await db.pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN
       ('tenants','api_keys','model_prices','usage','schema_migrations') ORDER BY 1`,
    );
    expect(tables.rows).toHaveLength(5);
  });

  it('creates the monthly usage partitions idempotently and routes rows into them', async () => {
    const expected = [...expectedPartitionNames(), 'usage_default'].sort();
    expect(await partitionNames()).toEqual(expected);
    await db.pool.query('SELECT gk_ensure_usage_partitions(3)');
    expect(await ensurePartitionsGuarded(db.pool, 3)).toBe(true);
    expect(await partitionNames()).toEqual(expected);

    const tenant = await createTenant(db.pool, { name: 't', plan: 'free', monthlyBudgetMicros: 0 });
    const { info } = await createKey(db.pool, { tenantId: tenant.id, rpm: 1, burst: 1 });
    const inserted = await db.pool.query<{ part: string }>(
      `INSERT INTO usage (ts, request_id, tenant_id, key_id, latency_ms, status)
       VALUES (now(), 'r1', $1, $2, 5, 200) RETURNING tableoid::regclass::text AS part`,
      [tenant.id, info.id],
    );
    expect(inserted.rows[0]?.part).toBe(expectedPartitionNames()[0]);
  });

  it('moves rows stuck in usage_default into a newly created partition instead of failing', async () => {
    const [missing] = expectedPartitionNames().slice(2, 3);
    const now = new Date();
    const ts = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 15, 12));
    const tenant = await createTenant(db.pool, {
      name: 't2',
      plan: 'free',
      monthlyBudgetMicros: 0,
    });
    const { info } = await createKey(db.pool, { tenantId: tenant.id, rpm: 1, burst: 1 });
    await db.pool.query(`DROP TABLE ${missing}`);
    await db.pool.query(
      `INSERT INTO usage (ts, request_id, tenant_id, key_id, latency_ms, status)
       VALUES ($1, 'stuck', $2, $3, 5, 200)`,
      [ts, tenant.id, info.id],
    );
    const before = await db.pool.query<{ part: string }>(
      `SELECT tableoid::regclass::text AS part FROM usage WHERE request_id = 'stuck'`,
    );
    expect(before.rows[0]?.part).toBe('usage_default');

    await db.pool.query('SELECT gk_ensure_usage_partitions(3)');

    const after = await db.pool.query<{ part: string; id: string }>(
      `SELECT tableoid::regclass::text AS part, id FROM usage WHERE request_id = 'stuck'`,
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]?.part).toBe(missing);
    expect(await partitionNames()).toEqual([...expectedPartitionNames(), 'usage_default'].sort());
    // The attached partition got the parent's indexes and keeps routing new rows.
    const idx = await db.pool.query(`SELECT 1 FROM pg_indexes WHERE tablename = $1`, [missing]);
    expect(idx.rowCount).toBeGreaterThanOrEqual(3);
    const next = await db.pool.query<{ part: string }>(
      `INSERT INTO usage (ts, request_id, tenant_id, key_id, latency_ms, status)
       VALUES ($1, 'after', $2, $3, 5, 200) RETURNING tableoid::regclass::text AS part`,
      [ts, tenant.id, info.id],
    );
    expect(next.rows[0]?.part).toBe(missing);
  });

  it('fails loudly when an applied migration was modified or its file is gone', async () => {
    await db.pool.query(`UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1`);
    await expect(migrate(db.pool)).rejects.toThrow(/modified after it was applied/);
    await expect(checkSchemaCurrent(db.pool)).rejects.toThrow(MigrationError);
    const original = (await loadMigrationFiles())[0]?.checksum ?? '';
    await db.pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = 1', [original]);

    const emptyDir = await scratchDir({});
    await expect(migrate(db.pool, { dir: emptyDir })).rejects.toThrow(/file is missing/);
  });

  it('two concurrent migrate() calls are safe: exactly one applies each migration', async () => {
    const fresh = await createTestDatabase();
    try {
      const results = await Promise.all([migrate(fresh.pool), migrate(fresh.pool)]);
      expect(results.flat()).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      await fresh.drop();
    }
  }, 20_000);

  it('rolls back a failing migration and applies earlier ones', async () => {
    const fresh = await createTestDatabase();
    try {
      const dir = await scratchDir({
        '0001_a.sql': 'CREATE TABLE a (id int);',
        '0002_b.sql': 'CREATE TABLE b (id int); SELECT broken_function();',
      });
      await expect(migrate(fresh.pool, { dir })).rejects.toThrow(/Migration 2 \(b\) failed/);
      const tables = await fresh.pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('a','b')`,
      );
      expect(tables.rows).toEqual([{ tablename: 'a' }]);
      expect(await checkSchemaCurrent(fresh.pool, dir)).toEqual({ pending: [2] });
    } finally {
      await fresh.drop();
    }
  }, 20_000);
});

describe('migration files', () => {
  it('rejects duplicate versions and badly named files', async () => {
    const dup = await scratchDir({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 1;' });
    await expect(loadMigrationFiles(dup)).rejects.toThrow(/Duplicate migration version 1/);
    const bad = await scratchDir({ '1_init.sql': 'SELECT 1;' });
    await expect(loadMigrationFiles(bad)).rejects.toThrow(/Bad migration file name/);
    const caps = await scratchDir({ '0001_Init.sql': 'SELECT 1;' });
    await expect(loadMigrationFiles(caps)).rejects.toThrow(/Bad migration file name/);
  });

  it('checksums ignore CRLF so a Windows checkout matches', async () => {
    expect(checksumOf('a\r\nb\r\n')).toBe(checksumOf('a\nb\n'));
    const dir = await scratchDir({ '0001_x.sql': 'SELECT 1;\r\nSELECT 2;\r\n' });
    const [file] = await loadMigrationFiles(dir);
    expect(file?.checksum).toBe(checksumOf('SELECT 1;\nSELECT 2;\n'));
  });

  it('the shipped migrations are numbered contiguously from 1', async () => {
    const files = await loadMigrationFiles(DEFAULT_MIGRATIONS_DIR);
    expect(files.map((f) => f.version)).toEqual(files.map((_, i) => i + 1));
  });
});
