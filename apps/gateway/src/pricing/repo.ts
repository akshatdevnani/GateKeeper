import type pg from 'pg';
import { z } from 'zod';
import { DomainError } from '../db/repo.ts';
import type { PriceRow } from './prices.ts';

// pg returns bigint columns as strings; parse them exactly instead of through Number.
const bigintColumn = z
  .string()
  .regex(/^\d+$/)
  .transform((s) => BigInt(s));

const priceRow = z.object({
  provider: z.string(),
  model: z.string(),
  input_micros_per_mtok: bigintColumn,
  output_micros_per_mtok: bigintColumn,
  cached_input_micros_per_mtok: bigintColumn,
  effective_from: z.date(),
});

export async function loadPriceRows(pool: Pick<pg.Pool, 'query'>): Promise<PriceRow[]> {
  const res = await pool.query(
    `SELECT provider, model, input_micros_per_mtok, output_micros_per_mtok,
            cached_input_micros_per_mtok, effective_from
       FROM model_prices ORDER BY provider, model, effective_from`,
  );
  return res.rows.map((r) => {
    const p = priceRow.parse(r);
    return {
      provider: p.provider,
      model: p.model,
      inputMicrosPerMtok: p.input_micros_per_mtok,
      outputMicrosPerMtok: p.output_micros_per_mtok,
      cachedInputMicrosPerMtok: p.cached_input_micros_per_mtok,
      effectiveFrom: p.effective_from,
    };
  });
}

/** Always a new row: history is kept. A duplicate (provider, model, effective_from) is an error. */
export async function insertPrice(pool: Pick<pg.Pool, 'query'>, price: PriceRow): Promise<void> {
  const res = await pool.query(
    `INSERT INTO model_prices
       (provider, model, input_micros_per_mtok, output_micros_per_mtok,
        cached_input_micros_per_mtok, effective_from)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [
      price.provider,
      price.model,
      price.inputMicrosPerMtok.toString(),
      price.outputMicrosPerMtok.toString(),
      price.cachedInputMicrosPerMtok.toString(),
      price.effectiveFrom,
    ],
  );
  if (res.rowCount === 0) {
    throw new DomainError(
      'invalid',
      `A price for ${price.provider}/${price.model} already exists effective ${price.effectiveFrom.toISOString()}; choose a different --effective-from`,
    );
  }
}
