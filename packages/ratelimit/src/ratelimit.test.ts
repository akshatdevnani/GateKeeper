import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBucket } from './local-bucket.ts';
import {
  ADMIT_LUA,
  bucketKey,
  createRateLimiter,
  monthOf,
  spendKey,
  windowKey,
} from './redis-limiter.ts';
import type { RateLimiter } from './redis-limiter.ts';

const REDIS_URL = process.env['TEST_REDIS_URL'] || 'redis://127.0.0.1:16379/15';
const MONTH = monthOf(new Date());

async function probe(): Promise<Redis | null> {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    connectTimeout: 1500,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return null;
  }
}

const redis = await probe();
if (!redis) {
  console.warn(
    `[ratelimit] SKIPPING Redis integration tests: cannot reach ${REDIS_URL}. Start it with \`docker compose up -d --wait postgres redis\`.`,
  );
}

describe('LocalBucket', () => {
  it('refills at rpm/60000 per ms, capped at burst', () => {
    let now = 0;
    const b = new LocalBucket({ rpm: 60, burst: 2, now: () => now }); // 1 token / second
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 1 });
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 0 });
    const denied = b.admit();
    expect(denied).toMatchObject({
      allowed: false,
      reason: 'rate',
      retryAfterMs: 1000,
      resetMs: 2000,
    });
    now += 500;
    expect(b.admit()).toMatchObject({ allowed: false, retryAfterMs: 500 });
    now += 500;
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 0 });
    now += 60_000;
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('fixed point: exact boundary refill (1 rpm, burst 2) in LocalBucket', () => {
    let now = 0;
    const b = new LocalBucket({ rpm: 1, burst: 2, now: () => now });
    expect(b.admit().allowed).toBe(true); // 2 -> 1 token at 0 ms
    now = 2;
    expect(b.admit().allowed).toBe(true); // 1 token + 2 units -> 0 tokens + 2 units
    now = 59_999;
    expect(b.admit()).toMatchObject({ allowed: false, retryAfterMs: 1, remaining: 0 });
    now = 60_000;
    expect(b.admit().allowed).toBe(true); // exactly 60000 units: not 59999.99... rounded away
    expect(() => new LocalBucket({ rpm: 1.5, burst: 2 })).toThrow(RangeError);
  });

  it('a clock stepping backwards never credits the same time twice', () => {
    let now = 10_000;
    const b = new LocalBucket({ rpm: 60, burst: 3, now: () => now }); // 1 token / s
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 2 }); // ts = 10000
    now = 20_000;
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 2 }); // refilled to full, then -1; ts = 20000
    now = 15_000; // clock steps back 5 s: no refill credit, and ts must stay 20000
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 1 });
    now = 20_000; // back at the high-water mark: the 5 s must not be counted again
    expect(b.admit()).toMatchObject({ allowed: true, remaining: 0 });
    expect(b.admit()).toMatchObject({ allowed: false, retryAfterMs: 1000 });
  });

  it('reserves budget, denies without changing state, and reconciles negative deltas', () => {
    const b = new LocalBucket({ rpm: 6000, burst: 100, now: () => 0 });
    const req = { reserveMicros: 30n, budgetMicros: 100n };
    for (let i = 0; i < 3; i++) expect(b.admit(req).allowed).toBe(true);
    expect(b.spentMicros).toBe(90n);
    expect(b.admit(req)).toMatchObject({ allowed: false, reason: 'budget', remaining: 97 });
    expect(b.spentMicros).toBe(90n);
    b.reconcile(-20n);
    expect(b.spentMicros).toBe(70n);
    expect(b.admit(req).allowed).toBe(true);
  });
});

describe.skipIf(!redis)('Redis limiter', () => {
  let limiter: RateLimiter;
  const tenants: string[] = [];

  const newTenant = (): string => {
    const id = `test-${randomBytes(6).toString('hex')}`;
    tenants.push(id);
    return id;
  };
  const seed = (tenant: string, micros = 0n) => limiter.seedSpend(tenant, MONTH, micros);
  const spendOf = async (tenant: string) =>
    BigInt((await redis!.get(spendKey(tenant, MONTH))) ?? -1);
  const base = (tenant: string) => ({
    tenantId: tenant,
    keyId: 'k1',
    month: MONTH,
    rpm: 60,
    burst: 10,
    reserveMicros: 0n,
    budgetMicros: 1_000_000n,
  });

  beforeAll(() => {
    limiter = createRateLimiter(redis!);
  });

  afterAll(async () => {
    for (const t of tenants) {
      const keys = await redis!.keys(`gk:{*${t}}*`);
      if (keys.length > 0) await redis!.del(...keys);
    }
    redis!.disconnect();
  });

  it('refills over real time and reports retry_after / reset', async () => {
    const t = newTenant();
    await seed(t);
    // 1 token / s: slow enough that a loaded parallel test run can't refill between the admits.
    const input = { ...base(t), rpm: 60, burst: 2 };
    expect(await limiter.admit(input)).toMatchObject({ status: 'allowed', remaining: 1 });
    expect(await limiter.admit(input)).toMatchObject({ status: 'allowed', remaining: 0 });
    const denied = await limiter.admit(input);
    expect(denied.status).toBe('denied');
    if (denied.status !== 'denied') throw new Error('unreachable');
    expect(denied.reason).toBe('rate');
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(1000);
    expect(denied.resetMs).toBeGreaterThan(1000);
    expect(denied.resetMs).toBeLessThanOrEqual(2000);
    await new Promise((r) => setTimeout(r, denied.retryAfterMs + 50));
    expect(await limiter.admit(input)).toMatchObject({ status: 'allowed' });
  });

  it('200 parallel admits on burst 10 allow exactly 10', async () => {
    const t = newTenant();
    await seed(t);
    const input = { ...base(t), rpm: 6, burst: 10 }; // negligible refill during the test
    const results = await Promise.all(Array.from({ length: 200 }, () => limiter.admit(input)));
    expect(results.filter((r) => r.status === 'allowed')).toHaveLength(10);
    expect(results.filter((r) => r.status === 'denied')).toHaveLength(190);
  });

  it('50 parallel reserves of 30 on budget 1000 allow exactly 33 and spend 990', async () => {
    const t = newTenant();
    await seed(t);
    const input = { ...base(t), rpm: 6000, burst: 1000, reserveMicros: 30n, budgetMicros: 1000n };
    const results = await Promise.all(Array.from({ length: 50 }, () => limiter.admit(input)));
    expect(results.filter((r) => r.status === 'allowed')).toHaveLength(33);
    const denied = results.filter((r) => r.status === 'denied');
    expect(denied).toHaveLength(17);
    for (const d of denied) expect(d).toMatchObject({ reason: 'budget', retryAfterMs: 0 });
    expect(await spendOf(t)).toBe(990n);
  });

  it('a denied request changes nothing', async () => {
    const t = newTenant();
    await seed(t, 90n);
    const okInput = { ...base(t), burst: 2, reserveMicros: 5n, budgetMicros: 100n };
    await limiter.admit(okInput);
    await limiter.admit(okInput);
    const snapshot = async () => [
      await redis!.hgetall(bucketKey(t, 'k1')),
      await redis!.get(spendKey(t, MONTH)),
      await redis!.pttl(bucketKey(t, 'k1')),
    ];
    const before = await snapshot();
    const rate = await limiter.admit(okInput); // bucket empty
    expect(rate).toMatchObject({ status: 'denied', reason: 'rate' });
    expect((await snapshot()).slice(0, 2)).toEqual(before.slice(0, 2));

    const t2 = newTenant();
    await seed(t2, 95n);
    const budget = await limiter.admit({ ...base(t2), reserveMicros: 10n, budgetMicros: 100n });
    expect(budget).toMatchObject({ status: 'denied', reason: 'budget', spentMicros: 95n });
    expect(await spendOf(t2)).toBe(95n);
    expect(await redis!.exists(bucketKey(t2, 'k1'))).toBe(0);
  });

  it('missing_spend changes nothing', async () => {
    const t = newTenant();
    const res = await limiter.admit({ ...base(t), reserveMicros: 10n });
    expect(res).toEqual({ status: 'missing_spend' });
    expect(await redis!.exists(bucketKey(t, 'k1'), spendKey(t, MONTH))).toBe(0);
    expect(await seed(t, 7n)).toBe(true);
    expect(await seed(t, 999n)).toBe(false); // NX: never overwrites
    expect(await limiter.admit({ ...base(t), reserveMicros: 10n })).toMatchObject({
      status: 'allowed',
      spentAfterMicros: 17n,
    });
  });

  it('reconcile applies negative deltas and ignores a missing key', async () => {
    const t = newTenant();
    expect(await limiter.reconcile(t, MONTH, -5n)).toBeNull();
    expect(await redis!.exists(spendKey(t, MONTH))).toBe(0);
    await seed(t);
    await limiter.admit({ ...base(t), reserveMicros: 100n });
    expect(await limiter.reconcile(t, MONTH, -40n)).toBe(60n);
    expect(await limiter.reconcile(t, MONTH, 15n)).toBe(75n);
    expect(await spendOf(t)).toBe(75n);
  });

  it('sets TTLs on the bucket and the spend counter', async () => {
    const t = newTenant();
    await seed(t);
    await limiter.admit({ ...base(t), reserveMicros: 1n });
    const bucketTtl = await redis!.pttl(bucketKey(t, 'k1'));
    expect(bucketTtl).toBeGreaterThan(0);
    expect(bucketTtl).toBeLessThanOrEqual(61_000);
    const spendTtl = await redis!.ttl(spendKey(t, MONTH));
    expect(spendTtl).toBeGreaterThan(30 * 24 * 3600);
    // A spend key without a TTL gets one on the next admit.
    const t2 = newTenant();
    await redis!.set(spendKey(t2, MONTH), '0');
    await limiter.admit(base(t2));
    expect(await redis!.ttl(spendKey(t2, MONTH))).toBeGreaterThan(0);
  });

  it('validates TTLs and numbers before any write (TS and Lua)', async () => {
    const t = newTenant();
    await seed(t, 5n);
    const bKey = bucketKey(t, 'k1');
    await expect(limiter.admit({ ...base(t), minBucketTtlMs: 1.5 })).rejects.toThrow(RangeError);
    await expect(limiter.admit({ ...base(t), spendTtlSeconds: 0 })).rejects.toThrow(RangeError);
    await expect(limiter.admit({ ...base(t), burst: 2 ** 40 })).rejects.toThrow(RangeError);

    // Bypass the TS layer: the script itself must reject a fractional TTL without having written.
    const evalAdmit = (args: string[], spend = spendKey(t, MONTH)) =>
      redis!.eval(ADMIT_LUA, 2, bKey, spend, ...args);
    await expect(evalAdmit(['60', '10', '1', '1', '1000', '1.5', '100'])).rejects.toThrow(
      /invalid/,
    );
    await expect(evalAdmit(['60', '10', '1', '1', '1000', '60000', '0'])).rejects.toThrow(
      /invalid/,
    );
    expect(await redis!.exists(bKey)).toBe(0);
    expect(await spendOf(t)).toBe(5n);

    // Stored spend near 2^53: spent + reserve would leave the safe range -> error, nothing written.
    const t2 = newTenant();
    await seed(t2, BigInt(Number.MAX_SAFE_INTEGER));
    await expect(
      limiter.admit({
        ...base(t2),
        reserveMicros: 1n,
        budgetMicros: BigInt(Number.MAX_SAFE_INTEGER),
      }),
    ).rejects.toThrow(/safe range/);
    expect(await redis!.exists(bucketKey(t2, 'k1'))).toBe(0);
    expect(await spendOf(t2)).toBe(BigInt(Number.MAX_SAFE_INTEGER));

    // A non-integer stored spend is refused too.
    const t3 = newTenant();
    await redis!.set(spendKey(t3, MONTH), '1e3');
    await expect(limiter.admit({ ...base(t3), reserveMicros: 1n })).rejects.toThrow(/integer/);
    expect(await redis!.exists(bucketKey(t3, 'k1'))).toBe(0);
  });

  it('reconcile distinguishes a -1 balance from a missing key and stays exact', async () => {
    const t = newTenant();
    expect(await limiter.reconcile(t, MONTH, 1n)).toBeNull();
    await seed(t, 0n);
    expect(await limiter.reconcile(t, MONTH, -1n)).toBe(-1n);

    const big = BigInt(Number.MAX_SAFE_INTEGER);
    const t2 = newTenant();
    await seed(t2, big);
    expect(await limiter.reconcile(t2, MONTH, -1n)).toBe(big - 1n); // exact: 9007199254740990
    await expect(limiter.reconcile(t2, MONTH, 2n)).rejects.toThrow(/safe range/);
    expect(await spendOf(t2)).toBe(big - 1n);
    await expect(limiter.reconcile(t2, MONTH, big + 1n)).rejects.toThrow(RangeError);
  });

  it('fixed point: exact thresholds and parity with LocalBucket at the boundary', async () => {
    const t = newTenant();
    await seed(t);
    const input = { ...base(t), rpm: 1, burst: 2 };
    const key = bucketKey(t, 'k1');
    const [sec, usec] = await redis!.time();
    const farFuture = String(Number(sec) * 1000 + Math.floor(Number(usec) / 1000) + 3_600_000);
    // A future ts_ms means no refill happens during the test, so the state is exactly what we seed.
    await redis!.hset(key, 'tokens', '59999', 'ts_ms', farFuture);
    expect(await limiter.admit(input)).toMatchObject({
      status: 'denied',
      reason: 'rate',
      retryAfterMs: 1,
      remaining: 0,
    });
    await redis!.hset(key, 'tokens', '60000', 'ts_ms', farFuture);
    expect(await limiter.admit(input)).toMatchObject({ status: 'allowed', remaining: 0 });
    expect(await redis!.hget(key, 'tokens')).toBe('0');

    // Same boundary on the local bucket (see the unit test): 59999 units deny, 60000 allow.
    let now = 0;
    const local = new LocalBucket({ rpm: 1, burst: 2, now: () => now });
    local.admit();
    now = 2;
    local.admit();
    now = 59_999;
    expect(local.admit()).toMatchObject({ allowed: false, retryAfterMs: 1 });
    now = 60_000;
    expect(local.admit().allowed).toBe(true);
  });

  it('keeps ts_ms at max(previous, now) when the clock is behind the saved timestamp', async () => {
    const t = newTenant();
    await seed(t);
    const key = bucketKey(t, 'k1');
    const [sec, usec] = await redis!.time();
    const ahead = Number(sec) * 1000 + Math.floor(Number(usec) / 1000) + 3_600_000;
    await redis!.hset(key, 'tokens', String(2 * 60_000), 'ts_ms', String(ahead));
    const res = await limiter.admit({ ...base(t), rpm: 60, burst: 2 });
    expect(res).toMatchObject({ status: 'allowed', remaining: 1 }); // no refill credit from a negative elapsed
    expect(await redis!.hget(key, 'ts_ms')).toBe(String(ahead));
    expect(await redis!.hget(key, 'tokens')).toBe(String(60_000));
  });

  it('sliding window allows up to the limit, denies, then recovers', async () => {
    const t = newTenant();
    const input = { scope: `t:${t}`, name: 'ip', limit: 3, windowMs: 400 };
    const first = await limiter.slidingWindow(input);
    expect(first).toEqual({ allowed: true, remaining: 2, retryAfterMs: 0 });
    expect((await limiter.slidingWindow(input)).allowed).toBe(true);
    expect((await limiter.slidingWindow(input)).allowed).toBe(true);
    const denied = await limiter.slidingWindow(input);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(400);
    expect(await redis!.pttl(windowKey(`t:${t}`, 'ip'))).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 900)); // > 2 windows: everything expired
    expect((await limiter.slidingWindow(input)).allowed).toBe(true);
  });

  it('sliding window under concurrency never exceeds the limit', async () => {
    const t = newTenant();
    const input = { scope: `t:${t}`, name: 'burst', limit: 7, windowMs: 60_000 };
    const results = await Promise.all(
      Array.from({ length: 40 }, () => limiter.slidingWindow(input)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(7);
  });

  it('matches LocalBucket decisions for the same sequence', async () => {
    const t = newTenant();
    await seed(t);
    const local = new LocalBucket({ rpm: 6, burst: 5 }); // refill is negligible within the test
    local.setSpent(0n);
    const input = { ...base(t), rpm: 6, burst: 5, reserveMicros: 40n, budgetMicros: 150n };
    for (let i = 0; i < 8; i++) {
      const r = await limiter.admit(input);
      const l = local.admit({ reserveMicros: 40n, budgetMicros: 150n });
      expect(r.status === 'allowed').toBe(l.allowed);
      if (r.status === 'allowed' && l.allowed) {
        expect(r.remaining).toBe(l.remaining);
        expect(r.spentAfterMicros).toBe(l.spentAfterMicros);
      } else if (r.status === 'denied' && !l.allowed) {
        expect(r.reason).toBe(l.reason);
        expect(r.remaining).toBe(l.remaining);
      }
    }
    expect(await spendOf(t)).toBe(local.spentMicros);
    expect(local.spentMicros).toBe(120n);
  });
});
