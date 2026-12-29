export type PlanName = 'free' | 'pro' | 'demo' | 'internal';

/** What the rest of the pipeline knows about the caller; attached to `request.auth`. */
export interface AuthContext {
  readonly keyId: string;
  readonly keyPrefix: string;
  readonly tenantId: string;
  readonly plan: PlanName;
  readonly rpm: number;
  readonly burst: number;
  /** The tenant's monthly budget (the column is NOT NULL, so there is no "unlimited"; 0 = nothing). */
  readonly monthlyBudgetMicros: bigint;
  readonly debugTrace: boolean;
  readonly promptLogging: boolean;
  readonly cacheExact: boolean;
  readonly cacheSemantic: boolean;
}

export interface KeyRecord extends AuthContext {
  readonly revoked: boolean;
  readonly tenantDisabled: boolean;
}

/** Where key lookups come from: Postgres in production, an in-memory fake in tests. */
export interface KeyStore {
  findKeyByHash(hash: Buffer): Promise<KeyRecord | undefined>;
}
