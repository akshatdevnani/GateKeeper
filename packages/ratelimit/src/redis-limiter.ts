import { readFileSync } from 'node:fs';
import type { Redis } from 'ioredis';

const lua = (name: string): string =>
  readFileSync(new URL(`./lua/${name}.lua`, import.meta.url), 'utf8');

export const ADMIT_LUA = lua('admit');
export const RECONCILE_LUA = lua('reconcile');
export const SLIDING_WINDOW_LUA = lua('slidingWindow');

export const DEFAULT_SPEND_TTL_S = 35 * 24 * 3600;
export const DEFAULT_MIN_BUCKET_TTL_MS = 60_000;

export interface AdmitInput {
  tenantId: string;
  keyId: string;
  /** UTC month, `YYYYMM` (see `monthOf`). */
  month: string;
  rpm: number;
  burst: number;
  /** Tokens consumed per request (default 1). */
  cost?: number;
  reserveMicros: bigint;
  budgetMicros: bigint;
  minBucketTtlMs?: number;
  spendTtlSeconds?: number;
}

export type AdmitResult =
  | {
      status: 'allowed';
      remaining: number;
      resetMs: number;
      spentAfterMicros: bigint;
    }
  | {
      status: 'denied';
      reason: 'rate' | 'budget';
      remaining: number;
      /** Milliseconds until `cost` tokens are available. 0 for budget denials (wait for next month). */
      retryAfterMs: number;
      resetMs: number;
      spentMicros: bigint;
    }
  | { status: 'missing_spend' };

export interface WindowInput {
  scope: string;
  name: string;
  limit: number;
  windowMs: number;
  cost?: number;
}

export interface WindowResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiter {
  admit(input: AdmitInput): Promise<AdmitResult>;
  /**
   * Applies actual − reserved to the month's spend (|value| stays within 2^53-1, ~$9e9). Returns the new
   * spend, or null when the key is absent (a real balance of -1n is a normal, distinct result).
   */
  reconcile(tenantId: string, month: string, deltaMicros: bigint): Promise<bigint | null>;
  /** `SET NX EX`: seeds a missing spend counter (e.g. rebuilt from Postgres). True when it was written. */
  seedSpend(
    tenantId: string,
    month: string,
    spentMicros: bigint,
    ttlSeconds?: number,
  ): Promise<boolean>;
  slidingWindow(input: WindowInput): Promise<WindowResult>;
}

/** Month as `YYYYMM` in UTC. */
export function monthOf(date: Date): string {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function assertKeyPart(value: string, what: string): void {
  if (value === '' || /[{}\s]/.test(value)) {
    throw new RangeError(`${what} must be non-empty and contain no braces or whitespace`);
  }
}

/** Hash tag `{t:<tenant>}` keeps a tenant's bucket and spend keys in one Redis Cluster slot. */
export function bucketKey(tenantId: string, keyId: string): string {
  assertKeyPart(tenantId, 'tenantId');
  assertKeyPart(keyId, 'keyId');
  return `gk:{t:${tenantId}}:rl:${keyId}`;
}

export function spendKey(tenantId: string, month: string): string {
  assertKeyPart(tenantId, 'tenantId');
  if (!/^\d{6}$/.test(month)) throw new RangeError('month must be YYYYMM');
  return `gk:{t:${tenantId}}:spend:${month}`;
}

export function windowKey(scope: string, name: string): string {
  assertKeyPart(scope, 'scope');
  assertKeyPart(name, 'name');
  return `gk:{${scope}}:sw:${name}`;
}

function micros(value: bigint, what: string): string {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${what} must be within 0..2^53-1 micro-dollars`);
  }
  return value.toString();
}

/** Positive integer, at most `max` (default 2^53-1). */
function positiveInt(value: number, what: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isInteger(value) || value <= 0 || value > max)
    throw new RangeError(`${what} must be a positive integer <= ${max}`);
  return value;
}

/** 1 token = 60000 fixed-point units inside the script, so burst * 60000 must stay below 2^53. */
const MAX_BURST = Math.floor(Number.MAX_SAFE_INTEGER / 60_000);

interface LimiterCommands {
  gkAdmit(...args: (string | number)[]): Promise<unknown[]>;
  gkReconcile(...args: (string | number)[]): Promise<string | null>;
  gkWindow(...args: (string | number)[]): Promise<unknown[]>;
}

/** Registers the Lua scripts on `redis` (loaded once, then called by EVALSHA) and returns a typed API. */
export function createRateLimiter(redis: Redis): RateLimiter {
  redis.defineCommand('gkAdmit', { numberOfKeys: 2, lua: ADMIT_LUA });
  redis.defineCommand('gkReconcile', { numberOfKeys: 1, lua: RECONCILE_LUA });
  redis.defineCommand('gkWindow', { numberOfKeys: 1, lua: SLIDING_WINDOW_LUA });
  const cmd = redis as unknown as LimiterCommands;

  return {
    async admit(input) {
      const raw = await cmd.gkAdmit(
        bucketKey(input.tenantId, input.keyId),
        spendKey(input.tenantId, input.month),
        positiveInt(input.rpm, 'rpm'),
        positiveInt(input.burst, 'burst', MAX_BURST),
        positiveInt(input.cost ?? 1, 'cost', MAX_BURST),
        micros(input.reserveMicros, 'reserveMicros'),
        micros(input.budgetMicros, 'budgetMicros'),
        positiveInt(input.minBucketTtlMs ?? DEFAULT_MIN_BUCKET_TTL_MS, 'minBucketTtlMs'),
        positiveInt(input.spendTtlSeconds ?? DEFAULT_SPEND_TTL_S, 'spendTtlSeconds'),
      );
      const [code, reason, remaining, retryAfterMs, resetMs, spent] = raw as [
        number,
        string,
        number,
        number,
        number,
        number,
      ];
      if (code === -1) return { status: 'missing_spend' };
      if (code === 1) {
        return {
          status: 'allowed',
          remaining,
          resetMs,
          spentAfterMicros: BigInt(spent),
        };
      }
      return {
        status: 'denied',
        reason: reason === 'budget' ? 'budget' : 'rate',
        remaining,
        retryAfterMs,
        resetMs,
        spentMicros: BigInt(spent),
      };
    },

    async reconcile(tenantId, month, deltaMicros) {
      if (
        deltaMicros > BigInt(Number.MAX_SAFE_INTEGER) ||
        deltaMicros < -BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        throw new RangeError('deltaMicros out of safe range');
      }
      const result = await cmd.gkReconcile(spendKey(tenantId, month), deltaMicros.toString());
      return result === null ? null : BigInt(result);
    },

    async seedSpend(tenantId, month, spentMicros, ttlSeconds = DEFAULT_SPEND_TTL_S) {
      const res = await redis.set(
        spendKey(tenantId, month),
        micros(spentMicros, 'spentMicros'),
        'EX',
        positiveInt(ttlSeconds, 'ttlSeconds'),
        'NX',
      );
      return res === 'OK';
    },

    async slidingWindow(input) {
      const raw = (await cmd.gkWindow(
        windowKey(input.scope, input.name),
        positiveInt(input.limit, 'limit'),
        positiveInt(input.windowMs, 'windowMs'),
        positiveInt(input.cost ?? 1, 'cost'),
      )) as [number, number, number];
      return { allowed: raw[0] === 1, remaining: raw[1], retryAfterMs: raw[2] };
    },
  };
}
