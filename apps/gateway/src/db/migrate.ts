/**
 * Plain-SQL migration runner (ADR-006, ADR-024).
 *
 * Files in `db/migrations/` are named `NNNN_snake_name.sql` and applied in version order, each in
 * its own transaction together with its `schema_migrations` row. A session-level advisory lock
 * on one dedicated connection serialises runners, so several replicas booting at once are safe.
 * Because every file runs in a transaction, a migration cannot use `CREATE INDEX CONCURRENTLY`.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export const MIGRATION_LOCK_ID = 4_173_210_001;

export const DEFAULT_MIGRATIONS_DIR = new URL('../../../../db/migrations/', import.meta.url);

const FILE_NAME = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly sql: string;
}

export interface MigrateOptions {
  dir?: URL | string;
}

/** CRLF is normalised first so a Windows checkout does not change the checksum. */
export function checksumOf(content: string): string {
  return createHash('sha256').update(content.replaceAll('\r\n', '\n')).digest('hex');
}

export async function loadMigrationFiles(
  dir: URL | string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrationFile[]> {
  const dirPath = typeof dir === 'string' ? dir : fileURLToPath(dir);
  const names = (await readdir(dirPath)).filter((n) => n.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  const seen = new Map<number, string>();
  for (const fileName of names) {
    const match = FILE_NAME.exec(fileName);
    if (!match?.[1] || !match[2]) {
      throw new MigrationError(
        `Bad migration file name "${fileName}"; expected NNNN_snake_name.sql`,
      );
    }
    const version = Number(match[1]);
    const previous = seen.get(version);
    if (previous !== undefined) {
      throw new MigrationError(
        `Duplicate migration version ${version}: ${previous} and ${fileName}`,
      );
    }
    seen.set(version, fileName);
    const sql = (await readFile(join(dirPath, fileName), 'utf8')).replaceAll('\r\n', '\n');
    files.push({ version, name: match[2], checksum: checksumOf(sql), sql });
  }
  return files.sort((a, b) => a.version - b.version);
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

async function readApplied(client: Pick<pg.Pool, 'query'>): Promise<AppliedRow[]> {
  const exists = await client.query<{ present: boolean }>(
    `SELECT to_regclass('schema_migrations') IS NOT NULL AS present`,
  );
  if (!exists.rows[0]?.present) return [];
  const res = await client.query<AppliedRow>(
    'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
  );
  return res.rows;
}

/** Throws on drift; returns the files that still need to be applied. */
function pendingFiles(
  files: readonly MigrationFile[],
  applied: readonly AppliedRow[],
): MigrationFile[] {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of applied) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new MigrationError(
        `Migration ${row.version} (${row.name}) is applied but its file is missing`,
      );
    }
    if (file.checksum !== row.checksum) {
      throw new MigrationError(
        `Migration ${row.version} (${row.name}) was modified after it was applied; add a new migration instead`,
      );
    }
  }
  const done = new Set(applied.map((r) => r.version));
  return files.filter((f) => !done.has(f.version));
}

/** Applies every pending migration; returns the versions applied by this call. */
export async function migrate(pool: pg.Pool, opts: MigrateOptions = {}): Promise<number[]> {
  const files = await loadMigrationFiles(opts.dir);
  const client = await pool.connect();
  const applied: number[] = [];
  let locked = false;
  try {
    // Migrations may legitimately outlast the pool's statement timeout; the client is destroyed
    // afterwards, so this setting cannot leak into the pool.
    await client.query('SET statement_timeout = 0');
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    locked = true;
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const file of pendingFiles(files, await readApplied(client))) {
      try {
        await client.query('BEGIN');
        await client.query(file.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [file.version, file.name, file.checksum],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new MigrationError(
          `Migration ${file.version} (${file.name}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      applied.push(file.version);
    }
    return applied;
  } finally {
    if (locked)
      await client
        .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
        .catch(() => undefined);
    client.release(true);
  }
}

/** Reports pending versions without applying anything. Throws on checksum drift. */
export async function checkSchemaCurrent(
  pool: pg.Pool,
  dir?: URL | string,
): Promise<{ pending: number[] }> {
  const files = await loadMigrationFiles(dir);
  const applied = await readApplied(pool);
  return { pending: pendingFiles(files, applied).map((f) => f.version) };
}
