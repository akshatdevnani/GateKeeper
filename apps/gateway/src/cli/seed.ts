/**
 * `pnpm db:seed`: local-dev helper. Ensures a `local-dev` tenant and a `demo` (playground) tenant
 * and prints a fresh key for each on every run.
 */
import { createPool } from '../db/pool.ts';
import { ensurePartitionsGuarded } from '../db/database.ts';
import { migrate } from '../db/migrate.ts';
import { createKey, createTenant, findTenantByName } from '../db/repo.ts';
import { loadCliDatabaseConfig, runCli, UsageError } from './common.ts';

const TENANT_NAME = 'local-dev';
const DEMO_TENANT_NAME = 'demo';

await runCli(async () => {
  if (process.env['NODE_ENV'] === 'production') {
    throw new UsageError('db:seed refuses to run when NODE_ENV=production');
  }
  const pool = createPool(loadCliDatabaseConfig());
  try {
    await migrate(pool);
    await ensurePartitionsGuarded(pool, 3, { wait: true });
    const tenant =
      (await findTenantByName(pool, TENANT_NAME)) ??
      (await createTenant(pool, {
        name: TENANT_NAME,
        plan: 'internal',
        monthlyBudgetMicros: 5_000_000,
      }));
    const { key, info } = await createKey(pool, {
      tenantId: tenant.id,
      name: 'seed',
      rpm: 600,
      burst: 60,
      debugTrace: true,
    });
    console.log(`Tenant ${TENANT_NAME} (${tenant.id}), key ${info.id}`);
    console.log(`API key (shown once): ${key}`);
    console.log(`Use it as: Authorization: Bearer ${key}`);

    // The playground's tenant: plan `demo`, a $5 monthly budget, and a debug_trace key (the
    // trace header and fault injection only work for such keys). Set it as DEMO_API_KEY.
    const demo =
      (await findTenantByName(pool, DEMO_TENANT_NAME)) ??
      (await createTenant(pool, {
        name: DEMO_TENANT_NAME,
        plan: 'demo',
        monthlyBudgetMicros: 5_000_000,
      }));
    const demoKey = await createKey(pool, {
      tenantId: demo.id,
      name: 'seed-playground',
      rpm: 60,
      burst: 20,
      debugTrace: true,
    });
    console.log(`Tenant ${DEMO_TENANT_NAME} (${demo.id}), key ${demoKey.info.id}`);
    console.log(`Demo key (shown once; the playground reads it from the environment):`);
    console.log(`DEMO_API_KEY=${demoKey.key}`);
  } finally {
    await pool.end();
  }
});
