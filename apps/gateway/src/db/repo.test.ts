import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateApiKey, hashApiKey } from '../auth/keys.ts';
import { createLastUsedTracker } from './database.ts';
import { migrate } from './migrate.ts';
import {
  DomainError,
  createKey,
  createTenant,
  findKeyByHash,
  getTenant,
  listKeys,
  listTenants,
  revokeKey,
  touchKeys,
  updateTenant,
} from './repo.ts';
import { createTestDatabase } from './test-db.ts';
import type { TestDatabase } from './test-db.ts';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await migrate(db.pool);
});

afterAll(async () => {
  await db?.drop();
});

const newTenant = (plan: 'free' | 'pro' | 'demo' | 'internal' = 'free') =>
  createTenant(db.pool, { name: `t-${plan}`, plan, monthlyBudgetMicros: 5_000_000 });

describe('tenant repository', () => {
  it('creates, reads, lists and updates tenants with integer micro-dollars', async () => {
    const t = await newTenant();
    expect(t).toMatchObject({
      plan: 'free',
      monthly_budget_micros: 5_000_000,
      prompt_logging: false,
      cache_exact: true,
      cache_semantic: true,
      disabled_at: null,
    });
    expect(await getTenant(db.pool, t.id)).toEqual(t);
    expect((await listTenants(db.pool)).map((x) => x.id)).toContain(t.id);

    const updated = await updateTenant(db.pool, t.id, {
      plan: 'pro',
      monthlyBudgetMicros: Number.MAX_SAFE_INTEGER,
      cacheSemantic: false,
    });
    expect(updated).toMatchObject({
      plan: 'pro',
      monthly_budget_micros: Number.MAX_SAFE_INTEGER,
      cache_semantic: false,
    });
  });

  it('disabling sets disabled_at once and enabling clears it', async () => {
    const t = await newTenant();
    const first = await updateTenant(db.pool, t.id, { disabled: true });
    expect(first.disabled_at).not.toBeNull();
    const again = await updateTenant(db.pool, t.id, { disabled: true });
    expect(again.disabled_at).toBe(first.disabled_at);
    expect((await updateTenant(db.pool, t.id, { disabled: false })).disabled_at).toBeNull();
  });

  it('rejects empty patches, unknown tenants and invalid budgets', async () => {
    const t = await newTenant();
    await expect(updateTenant(db.pool, t.id, {})).rejects.toMatchObject({ kind: 'invalid' });
    await expect(
      updateTenant(db.pool, '00000000-0000-4000-8000-000000000000', { disabled: true }),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(updateTenant(db.pool, t.id, { monthlyBudgetMicros: -1 })).rejects.toBeInstanceOf(
      DomainError,
    );
    await expect(
      createTenant(db.pool, { name: 'x', plan: 'free', monthlyBudgetMicros: 1.5 }),
    ).rejects.toBeInstanceOf(DomainError);
  });
});

describe('key repository', () => {
  it('creates a key whose hash and prefix are stored, never the raw key', async () => {
    const t = await newTenant();
    const { key, info } = await createKey(db.pool, {
      tenantId: t.id,
      name: 'k',
      rpm: 60,
      burst: 10,
    });
    expect(key).toMatch(/^gk_[A-Za-z0-9_-]{43}$/);
    expect(info).toMatchObject({ prefix: key.slice(0, 8), rpm: 60, burst: 10, debug_trace: false });
    expect(JSON.stringify(info)).not.toContain(key);

    const row = await db.pool.query<{ key_hash: Buffer }>(
      'SELECT key_hash FROM api_keys WHERE id = $1',
      [info.id],
    );
    expect(row.rows[0]?.key_hash.equals(hashApiKey(key))).toBe(true);
    expect((await listKeys(db.pool, t.id)).map((k) => k.id)).toEqual([info.id]);
  });

  it('allows debug_trace only for demo and internal tenants', async () => {
    const free = await newTenant('free');
    await expect(
      createKey(db.pool, { tenantId: free.id, rpm: 1, burst: 1, debugTrace: true }),
    ).rejects.toMatchObject({ kind: 'invalid' });
    const demo = await newTenant('demo');
    const { info } = await createKey(db.pool, {
      tenantId: demo.id,
      rpm: 1,
      burst: 1,
      debugTrace: true,
    });
    expect(info.debug_trace).toBe(true);
    await expect(updateTenant(db.pool, demo.id, { plan: 'free' })).rejects.toMatchObject({
      kind: 'invalid',
    });
    await revokeKey(db.pool, info.id);
    expect((await updateTenant(db.pool, demo.id, { plan: 'free' })).plan).toBe('free');
  });

  it('refuses keys for unknown or disabled tenants', async () => {
    await expect(
      createKey(db.pool, { tenantId: '00000000-0000-4000-8000-000000000000', rpm: 1, burst: 1 }),
    ).rejects.toMatchObject({ kind: 'not_found' });
    const t = await newTenant();
    await updateTenant(db.pool, t.id, { disabled: true });
    await expect(createKey(db.pool, { tenantId: t.id, rpm: 1, burst: 1 })).rejects.toMatchObject({
      kind: 'invalid',
    });
  });

  it('revokeKey is idempotent and keeps the original revoked_at', async () => {
    const t = await newTenant();
    const { info } = await createKey(db.pool, { tenantId: t.id, rpm: 1, burst: 1 });
    const first = await revokeKey(db.pool, info.id);
    expect(first.revoked_at).not.toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    expect((await revokeKey(db.pool, info.id)).revoked_at).toBe(first.revoked_at);
    await expect(revokeKey(db.pool, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it('findKeyByHash returns the joined key and tenant fields', async () => {
    const t = await createTenant(db.pool, {
      name: 'joined',
      plan: 'pro',
      monthlyBudgetMicros: 1,
      promptLogging: true,
      cacheSemantic: false,
    });
    const { key, info } = await createKey(db.pool, { tenantId: t.id, rpm: 30, burst: 5 });
    expect(await findKeyByHash(db.pool, hashApiKey(key))).toEqual({
      keyId: info.id,
      keyPrefix: key.slice(0, 8),
      tenantId: t.id,
      plan: 'pro',
      rpm: 30,
      burst: 5,
      monthlyBudgetMicros: 1n,
      debugTrace: false,
      promptLogging: true,
      cacheExact: true,
      cacheSemantic: false,
      revoked: false,
      tenantDisabled: false,
    });
    expect(await findKeyByHash(db.pool, hashApiKey(generateApiKey()))).toBeUndefined();

    await revokeKey(db.pool, info.id);
    await updateTenant(db.pool, t.id, { disabled: true });
    expect(await findKeyByHash(db.pool, hashApiKey(key))).toMatchObject({
      revoked: true,
      tenantDisabled: true,
    });
  });

  it('touchKeys and the batching tracker update last_used_at', async () => {
    const t = await newTenant();
    const a = await createKey(db.pool, { tenantId: t.id, rpm: 1, burst: 1 });
    const b = await createKey(db.pool, { tenantId: t.id, rpm: 1, burst: 1 });
    await touchKeys(db.pool, []);
    await touchKeys(db.pool, [a.info.id]);
    const keys = await listKeys(db.pool, t.id);
    expect(keys.find((k) => k.id === a.info.id)?.last_used_at).not.toBeNull();
    expect(keys.find((k) => k.id === b.info.id)?.last_used_at).toBeNull();

    const tracker = createLastUsedTracker(db.pool, { error() {}, info() {}, warn() {} }, 60_000);
    tracker.mark(b.info.id);
    tracker.mark(b.info.id);
    await tracker.flush();
    tracker.stop();
    expect(
      (await listKeys(db.pool, t.id)).find((k) => k.id === b.info.id)?.last_used_at,
    ).not.toBeNull();
  });
});
