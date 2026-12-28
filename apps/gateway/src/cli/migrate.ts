/** `pnpm db:migrate`: applies pending migrations and ensures the upcoming usage partitions. */
import { createPool } from '../db/pool.ts';
import { ensurePartitionsGuarded } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { loadCliDatabaseConfig, runCli } from './common.ts';

await runCli(async () => {
  const pool = createPool(loadCliDatabaseConfig());
  try {
    const applied = await migrate(pool);
    await ensurePartitionsGuarded(pool, 3, { wait: true });
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(', ')}`
        : 'Database is up to date; nothing applied.',
    );
  } finally {
    await pool.end();
  }
});
