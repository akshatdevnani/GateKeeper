/**
 * Black-box harness: starts the real mock-provider and the real gateway as child processes, creates
 * a throwaway tenant and key, and tears everything down again (children reaped, rows removed).
 * Nothing here is shared with the gateway's own in-process test helpers on purpose: the point is to
 * exercise the same entry points (`main.ts`) that Docker and Render run.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createKey, createTenant } from '../../../apps/gateway/src/db/repo.ts';

const MOCK_MAIN = fileURLToPath(
  new URL('../../../apps/mock-provider/src/main.ts', import.meta.url),
);
const GATEWAY_MAIN = fileURLToPath(new URL('../../../apps/gateway/src/main.ts', import.meta.url));

export const DEFAULT_DATABASE_URL = 'postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper';

/**
 * Same resolution as the gateway's integration tests (`db/test-db.ts`) and CI. `DATABASE_URL` is
 * deliberately never consulted: `pnpm test:compat:live` loads `.env`, which may point at a real
 * database that this harness must not migrate or write to.
 */
export function testDatabaseUrl(): string {
  return process.env['TEST_DATABASE_URL'] || DEFAULT_DATABASE_URL;
}

export interface StackOptions {
  /** Start the mock-provider and give the gateway its `mock/*` models. Default true. */
  mock?: boolean;
  /** Passed to the gateway as GROQ_API_KEY. Only the live suite sets it. */
  groqApiKey?: string;
  bodyLimitBytes?: number;
  mockChunkDelayMs?: number;
  /** Passed to the gateway as REDIS_URL; enables the exact cache. */
  redisUrl?: string;
}

export interface Stack {
  gatewayUrl: string;
  /** `gatewayUrl + '/v1'`: the only thing an app changes, besides the key. */
  baseURL: string;
  apiKey: string;
  tenantId: string;
  keyId: string;
  pool: pg.Pool;
  stop(): Promise<void>;
}

interface Child {
  name: string;
  proc: ChildProcess;
  output: string[];
  exited: Promise<void>;
}

// Every spawned child, so a failed or timed-out startup (or a crashed worker) cannot orphan one.
const liveChildren = new Set<Child>();
process.on('exit', () => {
  for (const child of liveChildren) child.proc.kill('SIGKILL');
});

// Only what Node needs to run on Windows and Linux. Never spread process.env into a child: it
// would leak GROQ_API_KEY (or any MOCK_*/GATEWAY settings) into the mock-only suite.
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

async function stopChild(child: Child): Promise<void> {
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

async function stopAll(children: readonly Child[]): Promise<void> {
  await Promise.all(children.map(stopChild));
}

/** The OS picks the port (PORT=0); the child reports the one it really bound on stdout. */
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

async function deleteFixtures(pool: pg.Pool, tenantId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query('DELETE FROM usage WHERE tenant_id = $1', [tenantId]);
    await client.query('DELETE FROM api_keys WHERE tenant_id = $1', [tenantId]);
    await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const useMock = options.mock ?? true;
  const databaseUrl = testDatabaseUrl();
  const children: Child[] = [];
  let pool: pg.Pool | undefined;
  let tenantId: string | undefined;

  const stop = async (): Promise<void> => {
    // Reap the processes first so nothing writes usage rows while the fixtures are deleted.
    await stopAll(children.splice(0).reverse());
    let failure: unknown;
    try {
      if (pool && tenantId) await deleteFixtures(pool, tenantId);
    } catch (err) {
      failure = err;
    } finally {
      await pool?.end().catch(() => undefined);
      pool = undefined;
    }
    if (failure) {
      throw new Error(`compat cleanup failed; tenant ${String(tenantId)} may be left behind`, {
        cause: failure,
      });
    }
  };

  try {
    const gatewayEnv: Record<string, string> = {
      ...baseEnv(),
      DATABASE_URL: databaseUrl,
      HOST: '127.0.0.1',
      PORT: '0',
      MIGRATE_ON_BOOT: 'true',
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
    };
    if (options.bodyLimitBytes !== undefined) {
      gatewayEnv['BODY_LIMIT_BYTES'] = String(options.bodyLimitBytes);
    }
    if (options.redisUrl) gatewayEnv['REDIS_URL'] = options.redisUrl;
    if (options.groqApiKey) gatewayEnv['GROQ_API_KEY'] = options.groqApiKey;

    if (useMock) {
      const mock = spawnChild('mock-provider', MOCK_MAIN, {
        ...baseEnv(),
        MOCK_HOST: '127.0.0.1',
        MOCK_PORT: '0',
        MOCK_CHUNK_DELAY_MS: String(options.mockChunkDelayMs ?? 0),
      });
      children.push(mock);
      const mockPort = await waitForPort(mock, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 15_000);
      await waitReady(`http://127.0.0.1:${mockPort}/v1/models`, mock, 15_000);
      gatewayEnv['MOCK_BASE_URL'] = `http://127.0.0.1:${mockPort}/v1`;
    }

    const gateway = spawnChild('gateway', GATEWAY_MAIN, gatewayEnv);
    children.push(gateway);
    // Fastify logs this only after migrations and price loading, once the socket is bound.
    const port = await waitForPort(
      gateway,
      /Server listening at http:\/\/127\.0\.0\.1:(\d+)/,
      30_000,
    );
    const gatewayUrl = `http://127.0.0.1:${port}`;
    await waitReady(`${gatewayUrl}/readyz`, gateway, 15_000);

    pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 3,
      connectionTimeoutMillis: 5000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
    });
    const tenant = await createTenant(pool, {
      name: `compat-${randomUUID()}`,
      plan: 'internal',
      monthlyBudgetMicros: 5_000_000,
    });
    tenantId = tenant.id;
    const created = await createKey(pool, { tenantId, rpm: 600, burst: 60 });

    return {
      gatewayUrl,
      baseURL: `${gatewayUrl}/v1`,
      apiKey: created.key,
      tenantId,
      keyId: created.info.id,
      pool,
      stop,
    };
  } catch (err) {
    await stop().catch((cleanupErr: unknown) => console.warn(String(cleanupErr)));
    throw err;
  }
}

/** A unique caller-supplied request id, so a usage lookup can only match this request. */
export function uniqueRequestId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export interface UsageRow {
  row_uid: string;
  request_id: string;
  provider: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  usage_estimated: boolean;
  cost_micros: string;
  status: number;
  client_aborted: boolean;
  error_code: string | null;
}

const WRITER_FLUSH_MS = 1200;

async function usageRows(stack: Stack, requestId: string): Promise<UsageRow[]> {
  const { rows } = await stack.pool.query<UsageRow>(
    `SELECT row_uid, request_id, provider, model, input_tokens, output_tokens, usage_estimated,
            cost_micros, status, client_aborted, error_code
       FROM usage WHERE request_id = $1 AND tenant_id = $2 AND key_id = $3`,
    [requestId, stack.tenantId, stack.keyId],
  );
  return rows;
}

/**
 * The writer flushes about once a second: poll until the request's row appears, wait one more
 * flush interval, then require that it is still exactly one row (a double-billed request fails).
 */
export async function waitForUsage(
  stack: Stack,
  requestId: string,
  timeoutMs = 8000,
): Promise<UsageRow> {
  const deadline = Date.now() + timeoutMs;
  while ((await usageRows(stack, requestId)).length === 0) {
    if (Date.now() > deadline) throw new Error(`no usage row for request ${requestId}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, WRITER_FLUSH_MS));
  const rows = await usageRows(stack, requestId);
  if (rows.length !== 1) {
    throw new Error(`expected exactly one usage row for ${requestId}, found ${rows.length}`);
  }
  return rows[0] as UsageRow;
}
