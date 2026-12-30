/**
 * Per-model latency tracker feeding the `gk/fast` alias. It keeps an exponentially weighted
 * moving average (alpha 0.2) of milliseconds to first byte per public model id, per gateway
 * replica, in memory only: it is a routing hint, not a metric of record (usage rows are).
 * Recent calls weigh more, so a provider that slows down loses `gk/fast` within a few requests.
 */
export const EWMA_ALPHA = 0.2;

export class LatencyTracker {
  readonly #alpha: number;
  readonly #ewma = new Map<string, number>();

  constructor(alpha: number = EWMA_ALPHA) {
    this.#alpha = alpha;
  }

  /** Records one successful attempt; the first sample seeds the average. */
  observe(modelId: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const previous = this.#ewma.get(modelId);
    this.#ewma.set(
      modelId,
      previous === undefined ? ms : this.#alpha * ms + (1 - this.#alpha) * previous,
    );
  }

  /** The average, or undefined for a model that has not succeeded yet. */
  get(modelId: string): number | undefined {
    return this.#ewma.get(modelId);
  }

  /** Every known average, for the provider-health endpoint. */
  snapshot(): { id: string; ewmaMs: number }[] {
    return [...this.#ewma].map(([id, ewmaMs]) => ({ id, ewmaMs }));
  }
}
