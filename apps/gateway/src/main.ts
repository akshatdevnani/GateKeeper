/**
 * Process entry point: validate config, start Fastify, drain and close on SIGTERM/SIGINT.
 */
import { buildApp } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { buildCatalogue } from './catalogue.ts';
import { createDatabase, ensurePartitionsGuarded, startPartitionJob } from './db/database.ts';
import { checkSchemaCurrent, migrate } from './db/migrate.ts';
import { createPool } from './db/pool.ts';
import { findMissingPrices } from './pricing/prices.ts';
import type { Config } from './config.ts';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const PARTITIONS_AHEAD = 3;

// The pool and app reference each other's logger, so route pool errors through a late-bound log.
const log = {
  error: (obj: object, msg: string): void => app.log.error(obj, msg),
  info: (obj: object, msg: string): void => app.log.info(obj, msg),
  warn: (obj: object, msg: string): void => app.log.warn(obj, msg),
};
const pool = createPool(config, log);
const db = createDatabase(pool, log);
const app = buildApp(config, { db });
let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) {
    app.log.warn({ signal }, 'second signal, forcing exit');
    process.exit(1);
  }
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  app.readiness.setDraining();

  const force = setTimeout(() => {
    app.log.error('shutdown timed out, forcing exit');
    process.exit(1);
  }, config.shutdownTimeoutMs);

  // The timer stays referenced so the process cannot exit 0 while close() is pending.
  app.close().then(
    () => {
      clearTimeout(force);
      process.exit(0);
    },
    (err: unknown) => {
      clearTimeout(force);
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    },
  );
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  app.log.fatal({ err: reason }, 'unhandled rejection');
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  app.log.fatal({ err }, 'uncaught exception');
  process.exit(1);
});

try {
  if (config.migrateOnBoot) {
    const applied = await migrate(pool);
    app.log.info({ applied }, 'database migrations done');
  } else {
    const { pending } = await checkSchemaCurrent(pool);
    if (pending.length > 0) {
      app.log.fatal(`Pending database migrations: ${pending.join(', ')}. Run pnpm db:migrate.`);
      process.exit(1);
    }
  }
  // Same guarded path as the daily job; if another replica holds the lock it is doing the work.
  const ran = await ensurePartitionsGuarded(pool, PARTITIONS_AHEAD);
  app.log.info({ ran }, 'usage partitions ensured');
  await db.priceBook.load();
} catch (err) {
  app.log.fatal({ err }, 'database is not ready');
  process.exit(1);
}

// Without a price a request's cost would silently be recorded as $0, so refuse to start.
const missingPrices = findMissingPrices(
  buildCatalogue(config)
    .list()
    .map((m) => ({ provider: m.provider.id, id: m.publicId })),
  db.priceBook,
  new Date(),
);
if (missingPrices.length > 0) {
  app.log.fatal(
    { missing: missingPrices },
    `No price for ${missingPrices.join(', ')}. Add one with: pnpm admin price:set --provider <p> --model <m> --input-usd-per-mtok <n> --output-usd-per-mtok <n>`,
  );
  process.exit(1);
}
db.priceBook.start();

const stopPartitionJob = startPartitionJob(pool, log, PARTITIONS_AHEAD);
app.addHook('onClose', (_instance, done) => {
  stopPartitionJob();
  done();
});

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.fatal({ err }, 'failed to start');
  process.exit(1);
}
