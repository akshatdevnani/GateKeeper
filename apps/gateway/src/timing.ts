/**
 * Per-request timing. Time spent waiting on the upstream and time spent waiting for the client
 * to drain are tracked separately so downstream backpressure is not blamed on the provider:
 * overhead = latency - upstream - downstream wait.
 */
export interface TimingSnapshot {
  latencyMs: number;
  upstreamMs: number;
  downstreamWaitMs: number;
  overheadMs: number;
  ttftMs: number | null;
}

export class RequestTimer {
  readonly #now: () => number;
  readonly #startedAt: number;
  #upstreamMs = 0;
  #downstreamMs = 0;
  #ttftMs: number | null = null;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
    this.#startedAt = now();
  }

  async upstream<T>(fn: () => Promise<T>): Promise<T> {
    const t = this.#now();
    try {
      return await fn();
    } finally {
      this.#upstreamMs += this.#now() - t;
    }
  }

  async downstream<T>(fn: () => Promise<T>): Promise<T> {
    const t = this.#now();
    try {
      return await fn();
    } finally {
      this.#downstreamMs += this.#now() - t;
    }
  }

  /** Call when the first content write is issued, before awaiting drain. */
  markFirstContent(): void {
    this.#ttftMs ??= this.#now() - this.#startedAt;
  }

  snapshot(): TimingSnapshot {
    const latencyMs = this.#now() - this.#startedAt;
    return {
      latencyMs,
      upstreamMs: this.#upstreamMs,
      downstreamWaitMs: this.#downstreamMs,
      overheadMs: Math.max(0, latencyMs - this.#upstreamMs - this.#downstreamMs),
      ttftMs: this.#ttftMs,
    };
  }
}
