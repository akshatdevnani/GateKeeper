-- Week 2 list prices: every model the default catalogue can serve beyond the 0002 set.
-- Micro-dollars per million tokens (input, output, cached input). Rows are never updated in
-- place; a price change is a new row with a later effective_from (see the gemini-3.8-flash pair).
-- ON CONFLICT DO NOTHING keeps the migration safe to run against a database an operator has
-- already priced by hand (pnpm admin price:set).
INSERT INTO model_prices
  (provider, model, input_micros_per_mtok, output_micros_per_mtok, cached_input_micros_per_mtok, effective_from)
VALUES
  ('gemini',    'gemini-3.1-flash-lite',  250000,  1500000,   25000, '2026-01-01T00:00:00Z'),
  ('gemini',    'gemini-3.8-flash',       750000,  3750000,   75000, '2026-01-01T00:00:00Z'),
  ('gemini',    'gemini-3.8-flash',      1500000,  7500000,  150000, '2027-01-01T00:00:00Z'),
  ('gemini',    'gemini-embedding-001',   150000,        0,       0, '2026-01-01T00:00:00Z'),
  ('anthropic', 'claude-haiku-5-5',       100000,   500000,   10000, '2026-01-01T00:00:00Z'),
  ('anthropic', 'claude-sonnet-5-6',     2000000, 10000000,  100000, '2026-01-01T00:00:00Z'),
  ('mockb',     'mock-small',            1000000,  2000000,  500000, '2026-01-01T00:00:00Z'),
  ('mockb',     'mock-large',            5000000, 10000000, 2500000, '2026-01-01T00:00:00Z'),
  ('mock',      'mock-embed',             100000,        0,       0, '2026-01-01T00:00:00Z'),
  ('ollama',    'nomic-embed-text',            0,        0,       0, '2026-01-01T00:00:00Z')
ON CONFLICT DO NOTHING;
