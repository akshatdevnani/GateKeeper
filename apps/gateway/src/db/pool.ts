import pg from 'pg';
import type { DatabaseConfig } from '../config.ts';

export interface PoolLogger {
  error(obj: object, msg: string): void;
}

/** One pool per process. Idle-client errors are logged: unhandled, they would crash Node. */
export function createPool(config: DatabaseConfig, log?: PoolLogger): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.databasePoolMax,
    connectionTimeoutMillis: 5000,
    statement_timeout: config.databaseStatementTimeoutMs,
    application_name: 'gatekeeper-gateway',
  });
  pool.on('error', (err) => {
    if (log) log.error({ err }, 'idle postgres client error');
    else console.error('idle postgres client error:', err.message);
  });
  return pool;
}
