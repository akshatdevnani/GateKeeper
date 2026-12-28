import type { TokenPrices } from './cost.ts';

export interface PriceRow extends TokenPrices {
  readonly provider: string;
  readonly model: string;
  readonly effectiveFrom: Date;
}

export interface PriceLogger {
  error(obj: object, msg: string): void;
}

export interface PriceBook {
  /** Loads all rows; throws on failure (used at boot, where a failure is fatal). */
  load(): Promise<void>;
  /** Starts the unref'd periodic refresh. Failures are logged and the last good copy is kept. */
  start(): void;
  stop(): void;
  /** The row with the latest `effective_from <= at`, or undefined. */
  lookup(provider: string, model: string, at: Date): PriceRow | undefined;
}

export const PRICE_REFRESH_MS = 5 * 60 * 1000;

const keyOf = (provider: string, model: string): string => `${provider}\u0000${model}`;

function index(rows: readonly PriceRow[]): Map<string, PriceRow[]> {
  const map = new Map<string, PriceRow[]>();
  for (const row of rows) {
    const key = keyOf(row.provider, row.model);
    const list = map.get(key) ?? [];
    list.push(row);
    map.set(key, list);
  }
  // Newest first, so lookup returns the first row that is already effective.
  for (const list of map.values()) {
    list.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
  }
  return map;
}

/** In-memory copy of `model_prices`, so pricing a request never touches the database. */
export function createPriceBook(
  loader: () => Promise<PriceRow[]>,
  log: PriceLogger,
  intervalMs = PRICE_REFRESH_MS,
): PriceBook {
  let table = new Map<string, PriceRow[]>();
  let timer: NodeJS.Timeout | undefined;
  const load = async (): Promise<void> => {
    table = index(await loader());
  };
  return {
    load,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        load().catch((err: unknown) => {
          log.error({ err }, 'failed to refresh model prices; keeping the last good copy');
        });
      }, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    lookup(provider, model, at) {
      return table.get(keyOf(provider, model))?.find((r) => r.effectiveFrom <= at);
    },
  };
}

export interface CatalogueEntry {
  provider: string;
  id: string;
}

/**
 * `provider/model` pairs of the catalogue that have no price effective at `at`. Catalogue ids are
 * `<provider>/<upstream model>`, and `model_prices.model` holds the upstream name.
 */
export function findMissingPrices(
  entries: readonly CatalogueEntry[],
  book: Pick<PriceBook, 'lookup'>,
  at: Date,
): string[] {
  return entries
    .filter((e) => !book.lookup(e.provider, e.id.slice(e.provider.length + 1), at))
    .map((e) => e.id);
}

export interface PriceSummary {
  provider: string;
  model: string;
  current: PriceRow | undefined;
  future: number;
  older: number;
}

/** One entry per (provider, model): the current price plus counts of scheduled and superseded rows. */
export function summarisePrices(rows: readonly PriceRow[], at: Date): PriceSummary[] {
  const out: PriceSummary[] = [];
  for (const list of index(rows).values()) {
    const first = list[0];
    if (!first) continue;
    const current = list.find((r) => r.effectiveFrom <= at);
    out.push({
      provider: first.provider,
      model: first.model,
      current,
      future: list.filter((r) => r.effectiveFrom > at).length,
      older: current ? list.length - list.filter((r) => r.effectiveFrom > at).length - 1 : 0,
    });
  }
  return out.sort((a, b) => `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`));
}
