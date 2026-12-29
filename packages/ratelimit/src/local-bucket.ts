export interface LocalBucketOptions {
  /** Positive integer. */
  rpm: number;
  /** Positive integer. */
  burst: number;
  /** Injectable clock (ms) for tests. */
  now?: () => number;
}

export interface LocalAdmitInput {
  /** Positive integer tokens (default 1). */
  cost?: number;
  /** Optional budget reservation, same rule as Redis: `spent + reserve > budget` denies. */
  reserveMicros?: bigint;
  budgetMicros?: bigint;
}

export type LocalAdmitResult =
  | { allowed: true; remaining: number; resetMs: number; spentAfterMicros: bigint }
  | {
      allowed: false;
      reason: 'rate' | 'budget';
      remaining: number;
      retryAfterMs: number;
      resetMs: number;
      spentMicros: bigint;
    };

const UNIT = 60_000;

/**
 * In-memory token bucket with the same semantics as `admit.lua`: capacity = burst, rate check before
 * budget check, and only an allowed call mutates state. Tokens are integer fixed-point units
 * (1 token = 60000 units) so a refill is exactly `elapsed_ms * rpm` units with no rounding, and the
 * saved timestamp is `max(previous, now)` so a clock stepping backwards never credits time twice.
 * Used when Redis is down (per replica, at rpm / replicas) and in unit tests.
 */
export class LocalBucket {
  readonly #rpm: number;
  readonly #capacity: number;
  readonly #now: () => number;
  #tokens: number;
  #ts: number;
  #spent = 0n;

  constructor(options: LocalBucketOptions) {
    if (!Number.isInteger(options.rpm) || options.rpm <= 0) {
      throw new RangeError('rpm must be a positive integer');
    }
    if (!Number.isInteger(options.burst) || options.burst <= 0) {
      throw new RangeError('burst must be a positive integer');
    }
    this.#rpm = options.rpm;
    this.#capacity = options.burst * UNIT;
    this.#now = options.now ?? Date.now;
    this.#tokens = this.#capacity;
    this.#ts = this.#now();
  }

  get spentMicros(): bigint {
    return this.#spent;
  }

  /** Seeds the local view of spend (last known value from Redis or Postgres). */
  setSpent(micros: bigint): void {
    this.#spent = micros;
  }

  /** Applies actual − reserved; may be negative. */
  reconcile(deltaMicros: bigint): void {
    this.#spent += deltaMicros;
  }

  admit(input: LocalAdmitInput = {}): LocalAdmitResult {
    const cost = input.cost ?? 1;
    if (!Number.isInteger(cost) || cost <= 0)
      throw new RangeError('cost must be a positive integer');
    const reserve = input.reserveMicros ?? 0n;
    const now = this.#now();
    const elapsed = Math.max(0, now - this.#ts);
    let tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#rpm);
    const costUnits = cost * UNIT;
    const msUntil = (target: number): number =>
      tokens >= target ? 0 : Math.ceil((target - tokens) / this.#rpm);

    if (tokens < costUnits) {
      return {
        allowed: false,
        reason: 'rate',
        remaining: Math.floor(tokens / UNIT),
        retryAfterMs: msUntil(costUnits),
        resetMs: msUntil(this.#capacity),
        spentMicros: this.#spent,
      };
    }
    if (input.budgetMicros !== undefined && this.#spent + reserve > input.budgetMicros) {
      return {
        allowed: false,
        reason: 'budget',
        remaining: Math.floor(tokens / UNIT),
        retryAfterMs: 0,
        resetMs: msUntil(this.#capacity),
        spentMicros: this.#spent,
      };
    }
    tokens -= costUnits;
    this.#tokens = tokens;
    this.#ts = Math.max(this.#ts, now);
    this.#spent += reserve;
    return {
      allowed: true,
      remaining: Math.floor(tokens / UNIT),
      resetMs: msUntil(this.#capacity),
      spentAfterMicros: this.#spent,
    };
  }
}
