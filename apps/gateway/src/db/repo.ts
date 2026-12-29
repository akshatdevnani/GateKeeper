import type pg from 'pg';
import { z } from 'zod';
import { generateApiKey, hashApiKey, keyPrefix } from '../auth/keys.ts';
import type { KeyRecord } from '../auth/store.ts';

/**
 * Tenant and API-key persistence: plain parameterised SQL, rows parsed with zod. The admin HTTP
 * routes and the CLI both call these functions, so the rules below live in exactly one place.
 */

export const PLANS = ['free', 'pro', 'demo', 'internal'] as const;
export type Plan = (typeof PLANS)[number];

const DEBUG_PLANS: readonly Plan[] = ['demo', 'internal'];

/** Raised for expected failures; the admin routes map `kind` to an HTTP status. */
export class DomainError extends Error {
  readonly kind: 'not_found' | 'invalid';

  constructor(kind: 'not_found' | 'invalid', message: string) {
    super(message);
    this.name = 'DomainError';
    this.kind = kind;
  }
}

// pg returns bigint as a string; JSON money is an integer within the safe range.
const bigintToNumber = z.string().transform((s, ctx) => {
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    ctx.addIssue({ code: 'custom', message: 'bigint outside the safe integer range' });
    return z.NEVER;
  }
  return n;
});

const iso = z.date().transform((d) => d.toISOString());
const isoOrNull = iso.nullable();

const tenantRow = z.object({
  id: z.string(),
  name: z.string(),
  plan: z.enum(PLANS),
  monthly_budget_micros: bigintToNumber,
  prompt_logging: z.boolean(),
  cache_exact: z.boolean(),
  cache_semantic: z.boolean(),
  created_at: iso,
  disabled_at: isoOrNull,
});
export type Tenant = z.infer<typeof tenantRow>;

const keyRow = z.object({
  id: z.string(),
  tenant_id: z.string(),
  prefix: z.string(),
  name: z.string().nullable(),
  rpm: z.number(),
  burst: z.number(),
  debug_trace: z.boolean(),
  revoked_at: isoOrNull,
  last_used_at: isoOrNull,
  created_at: iso,
});
export type ApiKeyInfo = z.infer<typeof keyRow>;

const KEY_COLUMNS =
  'id, tenant_id, prefix, name, rpm, burst, debug_trace, revoked_at, last_used_at, created_at';
const TENANT_COLUMNS =
  'id, name, plan, monthly_budget_micros, prompt_logging, cache_exact, cache_semantic, created_at, disabled_at';

export interface NewTenant {
  name: string;
  plan: Plan;
  monthlyBudgetMicros: number;
  promptLogging?: boolean | undefined;
  cacheExact?: boolean | undefined;
  cacheSemantic?: boolean | undefined;
}

export interface TenantPatch {
  plan?: Plan | undefined;
  monthlyBudgetMicros?: number | undefined;
  promptLogging?: boolean | undefined;
  cacheExact?: boolean | undefined;
  cacheSemantic?: boolean | undefined;
  disabled?: boolean | undefined;
}

export interface NewKey {
  tenantId: string;
  name?: string | undefined;
  rpm: number;
  burst: number;
  debugTrace?: boolean | undefined;
}

export function assertBudget(micros: number): void {
  if (!Number.isSafeInteger(micros) || micros < 0) {
    throw new DomainError('invalid', 'monthly_budget_micros must be an integer >= 0');
  }
}

async function inTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function createTenant(pool: pg.Pool, input: NewTenant): Promise<Tenant> {
  assertBudget(input.monthlyBudgetMicros);
  const res = await pool.query(
    `INSERT INTO tenants (name, plan, monthly_budget_micros, prompt_logging, cache_exact, cache_semantic)
     VALUES ($1, $2, $3, COALESCE($4, false), COALESCE($5, true), COALESCE($6, true))
     RETURNING ${TENANT_COLUMNS}`,
    [
      input.name,
      input.plan,
      input.monthlyBudgetMicros,
      input.promptLogging ?? null,
      input.cacheExact ?? null,
      input.cacheSemantic ?? null,
    ],
  );
  return tenantRow.parse(res.rows[0]);
}

export async function listTenants(pool: pg.Pool): Promise<Tenant[]> {
  const res = await pool.query(`SELECT ${TENANT_COLUMNS} FROM tenants ORDER BY created_at, id`);
  return res.rows.map((r) => tenantRow.parse(r));
}

export async function getTenant(pool: pg.Pool, id: string): Promise<Tenant | undefined> {
  const res = await pool.query(`SELECT ${TENANT_COLUMNS} FROM tenants WHERE id = $1`, [id]);
  return res.rows[0] ? tenantRow.parse(res.rows[0]) : undefined;
}

export async function findTenantByName(pool: pg.Pool, name: string): Promise<Tenant | undefined> {
  const res = await pool.query(
    `SELECT ${TENANT_COLUMNS} FROM tenants WHERE name = $1 ORDER BY created_at LIMIT 1`,
    [name],
  );
  return res.rows[0] ? tenantRow.parse(res.rows[0]) : undefined;
}

export async function updateTenant(pool: pg.Pool, id: string, patch: TenantPatch): Promise<Tenant> {
  const sets: string[] = [];
  const values: unknown[] = [id];
  const add = (column: string, value: unknown): void => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (patch.plan !== undefined) add('plan', patch.plan);
  if (patch.monthlyBudgetMicros !== undefined) {
    assertBudget(patch.monthlyBudgetMicros);
    add('monthly_budget_micros', patch.monthlyBudgetMicros);
  }
  if (patch.promptLogging !== undefined) add('prompt_logging', patch.promptLogging);
  if (patch.cacheExact !== undefined) add('cache_exact', patch.cacheExact);
  if (patch.cacheSemantic !== undefined) add('cache_semantic', patch.cacheSemantic);
  if (patch.disabled !== undefined) {
    // Disabling twice keeps the first timestamp.
    sets.push(patch.disabled ? 'disabled_at = COALESCE(disabled_at, now())' : 'disabled_at = NULL');
  }
  if (sets.length === 0) throw new DomainError('invalid', 'No fields to update');

  return inTransaction(pool, async (client) => {
    const current = await client.query<{ plan: Plan }>(
      'SELECT plan FROM tenants WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!current.rows[0]) throw new DomainError('not_found', 'Tenant not found');
    if (patch.plan !== undefined && !DEBUG_PLANS.includes(patch.plan)) {
      const debugKeys = await client.query(
        'SELECT 1 FROM api_keys WHERE tenant_id = $1 AND debug_trace AND revoked_at IS NULL LIMIT 1',
        [id],
      );
      if (debugKeys.rowCount) {
        throw new DomainError(
          'invalid',
          'Revoke the tenant debug_trace keys before moving it to a plan that does not allow them',
        );
      }
    }
    const res = await client.query(
      `UPDATE tenants SET ${sets.join(', ')} WHERE id = $1 RETURNING ${TENANT_COLUMNS}`,
      values,
    );
    return tenantRow.parse(res.rows[0]);
  });
}

/** Returns the stored key info plus the raw key, which exists nowhere else and is never logged. */
export async function createKey(
  pool: pg.Pool,
  input: NewKey,
): Promise<{ key: string; info: ApiKeyInfo }> {
  if (!Number.isSafeInteger(input.rpm) || input.rpm < 1 || input.rpm > 2_147_483_647) {
    throw new DomainError('invalid', 'rpm must be a positive integer');
  }
  if (!Number.isSafeInteger(input.burst) || input.burst < 1 || input.burst > 2_147_483_647) {
    throw new DomainError('invalid', 'burst must be a positive integer');
  }
  const raw = generateApiKey();
  const info = await inTransaction(pool, async (client) => {
    const tenant = await client.query<{ plan: Plan; disabled_at: Date | null }>(
      'SELECT plan, disabled_at FROM tenants WHERE id = $1 FOR SHARE',
      [input.tenantId],
    );
    const row = tenant.rows[0];
    if (!row) throw new DomainError('not_found', 'Tenant not found');
    if (row.disabled_at) throw new DomainError('invalid', 'Tenant is disabled');
    if (input.debugTrace === true && !DEBUG_PLANS.includes(row.plan)) {
      throw new DomainError('invalid', 'debug_trace is only allowed for demo and internal tenants');
    }
    const res = await client.query(
      `INSERT INTO api_keys (tenant_id, key_hash, prefix, name, rpm, burst, debug_trace)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${KEY_COLUMNS}`,
      [
        input.tenantId,
        hashApiKey(raw),
        keyPrefix(raw),
        input.name ?? null,
        input.rpm,
        input.burst,
        input.debugTrace === true,
      ],
    );
    return keyRow.parse(res.rows[0]);
  });
  return { key: raw, info };
}

export async function listKeys(pool: pg.Pool, tenantId: string): Promise<ApiKeyInfo[]> {
  const res = await pool.query(
    `SELECT ${KEY_COLUMNS} FROM api_keys WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tenantId],
  );
  return res.rows.map((r) => keyRow.parse(r));
}

/** Idempotent: a second revoke keeps the original `revoked_at`. */
export async function revokeKey(pool: pg.Pool, keyId: string): Promise<ApiKeyInfo> {
  return (await revokeKeyWithHash(pool, keyId)).info;
}

/** Like `revokeKey`, plus the key hash so the caller can evict auth caches. Never put it in a response. */
export async function revokeKeyWithHash(
  pool: pg.Pool,
  keyId: string,
): Promise<{ info: ApiKeyInfo; keyHash: Buffer }> {
  const res = await pool.query<{ key_hash: Buffer }>(
    `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1
     RETURNING ${KEY_COLUMNS}, key_hash`,
    [keyId],
  );
  const row = res.rows[0];
  if (!row) throw new DomainError('not_found', 'Key not found');
  return { info: keyRow.parse(row), keyHash: row.key_hash };
}

const lookupRow = z.object({
  key_id: z.string(),
  prefix: z.string(),
  rpm: z.number(),
  burst: z.number(),
  debug_trace: z.boolean(),
  revoked_at: isoOrNull,
  tenant_id: z.string(),
  plan: z.enum(PLANS),
  monthly_budget_micros: z.string().transform((s) => BigInt(s)),
  prompt_logging: z.boolean(),
  cache_exact: z.boolean(),
  cache_semantic: z.boolean(),
  tenant_disabled_at: isoOrNull,
});

/** The hot-path lookup: one JOIN, key and tenant together. */
export async function findKeyByHash(pool: pg.Pool, hash: Buffer): Promise<KeyRecord | undefined> {
  const res = await pool.query(
    `SELECT k.id AS key_id, k.prefix, k.rpm, k.burst, k.debug_trace, k.revoked_at,
            t.id AS tenant_id, t.plan, t.monthly_budget_micros, t.prompt_logging, t.cache_exact, t.cache_semantic,
            t.disabled_at AS tenant_disabled_at
       FROM api_keys k JOIN tenants t ON t.id = k.tenant_id
      WHERE k.key_hash = $1`,
    [hash],
  );
  if (!res.rows[0]) return undefined;
  const r = lookupRow.parse(res.rows[0]);
  return {
    keyId: r.key_id,
    keyPrefix: r.prefix,
    tenantId: r.tenant_id,
    plan: r.plan,
    rpm: r.rpm,
    burst: r.burst,
    monthlyBudgetMicros: r.monthly_budget_micros,
    debugTrace: r.debug_trace,
    promptLogging: r.prompt_logging,
    cacheExact: r.cache_exact,
    cacheSemantic: r.cache_semantic,
    revoked: r.revoked_at !== null,
    tenantDisabled: r.tenant_disabled_at !== null,
  };
}

export async function touchKeys(pool: pg.Pool, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await pool.query('UPDATE api_keys SET last_used_at = now() WHERE id = ANY($1::uuid[])', [ids]);
}
