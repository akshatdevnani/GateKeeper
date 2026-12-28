import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { TEST_DATABASE_URL } from '../test-support.ts';
import { createPool } from './pool.ts';

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

/**
 * Creates a uniquely named empty database so test files can run in parallel without colliding.
 * Fails loudly (no silent skip) when Postgres is not running.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const maintenanceUrl = process.env['TEST_DATABASE_URL'] || TEST_DATABASE_URL;
  const name = `gk_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: maintenanceUrl, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(
      `Cannot connect to Postgres at TEST_DATABASE_URL. Start it with \`docker compose up -d\`. (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(maintenanceUrl);
  url.pathname = `/${name}`;
  const pool = createPool({
    databaseUrl: url.toString(),
    databasePoolMax: 5,
    databaseStatementTimeoutMs: 10_000,
  });
  return {
    url: url.toString(),
    pool,
    async drop() {
      await pool.end().catch(() => undefined);
      const client = new pg.Client({ connectionString: maintenanceUrl });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}
