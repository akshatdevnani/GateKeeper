import { generateApiKey, hashApiKey, keyPrefix } from './auth/keys.ts';
import type { KeyRecord, KeyStore } from './auth/store.ts';
import type { AppDatabase } from './db/database.ts';

export const TEST_DATABASE_URL = 'postgres://gatekeeper:gatekeeper@127.0.0.1:15432/gatekeeper';

export const TEST_KEY = generateApiKey();

export function testRecord(raw: string, overrides: Partial<KeyRecord> = {}): KeyRecord {
  return {
    keyId: '11111111-1111-4111-8111-111111111111',
    keyPrefix: keyPrefix(raw),
    tenantId: '22222222-2222-4222-8222-222222222222',
    plan: 'internal',
    rpm: 600,
    burst: 60,
    // Generous so unrelated tests never hit a budget (1e12 micros = $1,000,000).
    monthlyBudgetMicros: 1_000_000_000_000n,
    debugTrace: false,
    promptLogging: false,
    cacheExact: true,
    cacheSemantic: true,
    revoked: false,
    tenantDisabled: false,
    ...overrides,
  };
}

/** An in-memory key store for tests that do not need Postgres. */
export function fakeKeyStore(records: Map<string, KeyRecord>): KeyStore & { calls: number } {
  const store = {
    calls: 0,
    findKeyByHash(hash: Buffer): Promise<KeyRecord | undefined> {
      store.calls++;
      return Promise.resolve(records.get(hash.toString('hex')));
    },
  };
  return store;
}

export function fakeDatabase(): AppDatabase {
  return {
    keyStore: fakeKeyStore(new Map([[hashApiKey(TEST_KEY).toString('hex'), testRecord(TEST_KEY)]])),
  };
}

export const TEST_AUTH_HEADER = { authorization: `Bearer ${TEST_KEY}` };
