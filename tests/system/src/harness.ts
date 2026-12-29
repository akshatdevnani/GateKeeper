/**
 * Multi-process harness: N real gateways + up to two real mock-providers as child processes (port 0),
 * one throwaway Postgres database (`gk_test_sys_*`, dropped on teardown), Redis DB 15, and one
 * tenant + key. Every child is reaped on teardown, even when startup or a test fails.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pg from 'pg';
import { createKey, createTenant } from '../../../apps/gateway/src/db/repo.ts';

const MOCK_MAIN = fileURLToPath(
  new URL('../../../apps/mock-provider/src/main.ts', import.meta.url),
);
const GATEWAY_MAIN = fileURLToPath(new URL('../../../apps/gateway/src/main.ts', import.meta.url));

export const DEFAULT_DATABASE_URL = 'postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper';
/** DB index 15 is reserved for these tests: nothing else in the repo uses it. */
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:16379/15';

/** `DATABASE_URL` is deliberately never consulted (see tests/compat/src/harness.ts). */
function adminDatabaseUrl(): string {
  return process.env['TEST_DATABASE_URL'] || DEFAULT_DATABASE_URL;
}

export function testRedisUrl(): string {
  return process.env['TEST_REDIS_URL'] || DEFAULT_REDIS_URL;
}

export interface Child {
  name: string;
  proc: ChildProcess;
  output: string[];
  exited: Promise<void>;
}

const liveChildren = new Set<Child>();
process.on('exit', () => {
  for (const child of liveChildren) child.proc.kill('SIGKILL');
});

// Never spread process.env into a child: it could leak provider keys or MOCK_*/GATEWAY settings.
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function spawnChild(name: string, script: string, env: Record<string, string>): Child {
  const proc = spawn(process.execPath, [script], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const output: string[] = [];
  const capture = (chunk: Buffer): void => {
    output.push(chunk.toString('utf8'));
    if (output.length > 500) output.shift();
  };
  proc.stdout.on('data', capture);
  proc.stderr.on('data', capture);
  const exited = new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.once('error', () => resolve());
  });
  const child = { name, proc, output, exited };
  liveChildren.add(child);
  void exited.then(() => liveChildren.delete(child));
  return child;
}

export async function stopChild(child: Child): Promise<void> {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  child.proc.kill();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), 5000);
  });
  const result = await Promise.race([child.exited.then(() => 'exited' as const), timeout]);
  clearTimeout(timer);
  if (result === 'timeout') {
    child.proc.kill('SIGKILL');
    await child.exited;
  }
}

async function waitForPort(child: Child, pattern: RegExp, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = pattern.exec(child.output.join(''));
    if (match?.[1]) return Number(match[1]);
    if (child.proc.exitCode !== null || child.proc.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `${child.name} did not report a listening port within ${timeoutMs} ms ` +
      `(exit code ${String(child.proc.exitCode)}).\n--- ${child.name} output ---\n${child.output.join('')}`,
  );
}

async function waitReady(url: string, child: Child, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.proc.exitCode !== null) break;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `${child.name} was not ready at ${url} within ${timeoutMs} ms (exit code ${String(child.proc.exitCode)}).\n` +
      `--- ${child.name} output ---\n${child.output.join('')}`,
  );
}

export interface MockHandle {
  child: Child;
  baseUrl: string;
  /** Kills the process and waits until it has exited (the port then refuses connections). */
  kill(): Promise<void>;
}

async function startMock(name: string, env: Record<string, string>): Promise<MockHandle> {
  const child = spawnChild(name, MOCK_MAIN, {
    ...baseEnv(),
    MOCK_HOST: '127.0.0.1',
    MOCK_PORT: '0',
    ...env,
  });
  const port = await waitForPort(child, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 15_000);
  await waitReady(`http://127.0.0.1:${port}/v1/models`, child, 15_000);
  return { child, baseUrl: `http://127.0.0.1:${port}/v1`, kill: () => stopChild(child) };
}

export interface SystemOptions {
  /** Number of gateway processes sharing the database and Redis. */
  gateways: number;
  /** Mock-providers to start; each value is that instance's env (e.g. `{ MOCK_STATUS: '503' }`). */
  mocks: { mock?: Record<string, string>; mockb?: Record<string, string> };
  /** Extra gateway env (retry and breaker knobs, ...). */
  gatewayEnv?: Record<string, string>;
  tenantBudgetMicros: number;
  rpm: number;
  burst: number;
}

export interface System {
  gatewayUrls: string[];
  /** `<gateway>/v1` per replica. */
  baseURLs: string[];
  apiKey: string;
  tenantId: string;
  keyId: string;
  pool: pg.Pool;
  redis: Redis;
  mock: MockHandle | undefined;
  mockb: MockHandle | undefined;
  /** Redis spend counter of the tenant for the current UTC month, or null when absent. */
  redisSpend(): Promise<bigint | null>;
  stop(): Promise<void>;
}

function utcMonth(date = new Date()): string {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export async function startSystem(options: SystemOptions): Promise<System> {
  const children: Child[] = [];
  const dbName = `gk_test_sys_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const adminUrl = adminDatabaseUrl();
  const redisUrl = testRedisUrl();
  let dbCreated = false;
  let pool: pg.Pool | undefined;
  let redis: Redis | undefined;
  let tenantId: string | undefined;

  const dropDatabase = async (): Promise<void> => {
    if (!dbCreated) return;
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      dbCreated = false;
    } finally {
      await admin.end().catch(() => undefined);
    }
  };

  const stop = async (): Promise<void> => {
    // Reap the processes first so nothing writes to Redis or Postgres during cleanup.
    await Promise.all(children.splice(0).map(stopChild));
    const failures: unknown[] = [];
    try {
      if (redis && tenantId) {
        // Only this tenant's keys (ids are unique per run); never FLUSHALL on a shared Redis.
        const keys = await redis.keys(`gk:{t:${tenantId}}:*`);
        if (keys.length > 0) await redis.del(...keys);
      }
    } catch (err) {
      failures.push(err);
    }
    redis?.disconnect();
    redis = undefined;
    await pool?.end().catch(() => undefined);
    pool = undefined;
    try {
      await dropDatabase();
    } catch (err) {
      failures.push(err);
    }
    if (failures.length > 0) {
      throw new Error(`system cleanup failed; database ${dbName} may be left behind`, {
        cause: failures[0],
      });
    }
  };

  try {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${dbName}"`);
      dbCreated = true;
    } finally {
      await admin.end().catch(() => undefined);
    }
    const databaseUrl = withDatabase(adminUrl, dbName);

    redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    await redis.ping();

    const gatewayEnv: Record<string, string> = {
      ...baseEnv(),
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      GATEWAY_REPLICAS: String(options.gateways),
      HOST: '127.0.0.1',
      PORT: '0',
      MIGRATE_ON_BOOT: 'true',
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      ...options.gatewayEnv,
    };

    let mock: MockHandle | undefined;
    let mockb: MockHandle | undefined;
    if (options.mocks.mock) {
      mock = await startMock('mock-provider(mock)', options.mocks.mock);
      children.push(mock.child);
      gatewayEnv['MOCK_BASE_URL'] = mock.baseUrl;
    }
    if (options.mocks.mockb) {
      mockb = await startMock('mock-provider(mockb)', options.mocks.mockb);
      children.push(mockb.child);
      gatewayEnv['MOCKB_BASE_URL'] = mockb.baseUrl;
    }

    const startGateway = async (index: number): Promise<string> => {
      const gateway = spawnChild(`gateway-${index}`, GATEWAY_MAIN, gatewayEnv);
      children.push(gateway);
      const port = await waitForPort(
        gateway,
        /Server listening at http:\/\/127\.0\.0\.1:(\d+)/,
        30_000,
      );
      const url = `http://127.0.0.1:${port}`;
      await waitReady(`${url}/readyz`, gateway, 15_000);
      return url;
    };

    // The first gateway migrates the fresh database; the rest then start in parallel.
    const gatewayUrls = [await startGateway(0)];
    gatewayUrls.push(
      ...(await Promise.all(
        Array.from({ length: options.gateways - 1 }, (_, i) => startGateway(i + 1)),
      )),
    );

    pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 3,
      connectionTimeoutMillis: 5000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
    });
    const tenant = await createTenant(pool, {
      name: `system-${randomUUID()}`,
      plan: 'internal',
      monthlyBudgetMicros: options.tenantBudgetMicros,
    });
    tenantId = tenant.id;
    const created = await createKey(pool, { tenantId, rpm: options.rpm, burst: options.burst });
    const activeRedis = redis;
    const activeTenant = tenantId;

    return {
      gatewayUrls,
      baseURLs: gatewayUrls.map((url) => `${url}/v1`),
      apiKey: created.key,
      tenantId,
      keyId: created.info.id,
      pool,
      redis,
      mock,
      mockb,
      async redisSpend() {
        const value = await activeRedis.get(`gk:{t:${activeTenant}}:spend:${utcMonth()}`);
        return value === null ? null : BigInt(value);
      },
      stop,
    };
  } catch (err) {
    await stop().catch((cleanupErr: unknown) => console.warn(String(cleanupErr)));
    throw err;
  }
}

export function uniqueRequestId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export interface UsageRow {
  request_id: string;
  provider: string | null;
  model: string | null;
  cost_micros: string;
  status: number;
  fallback: boolean;
  attempts: number;
  error_code: string | null;
}

const WRITER_FLUSH_MS = 1200;

async function usageRows(system: System, requestId: string): Promise<UsageRow[]> {
  const { rows } = await system.pool.query<UsageRow>(
    `SELECT request_id, provider, model, cost_micros, status, fallback, attempts, error_code
       FROM usage WHERE request_id = $1 AND tenant_id = $2`,
    [requestId, system.tenantId],
  );
  return rows;
}

/** Polls until the request's row appears, waits one flush interval, then requires exactly one row. */
export async function waitForUsage(
  system: System,
  requestId: string,
  timeoutMs = 10_000,
): Promise<UsageRow> {
  const deadline = Date.now() + timeoutMs;
  while ((await usageRows(system, requestId)).length === 0) {
    if (Date.now() > deadline) throw new Error(`no usage row for request ${requestId}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, WRITER_FLUSH_MS));
  const rows = await usageRows(system, requestId);
  if (rows.length !== 1) {
    throw new Error(`expected exactly one usage row for ${requestId}, found ${rows.length}`);
  }
  return rows[0] as UsageRow;
}

/** Polls `read` until `done` accepts its value or the timeout passes (then throws with the last value). */
export async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!done(last)) {
    if (Date.now() > deadline) {
      throw new Error(`${what} did not settle within ${timeoutMs} ms; last value: ${String(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    last = await read();
  }
  return last;
}
