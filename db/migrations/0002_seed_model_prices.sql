-- Seed list prices, in micro-dollars per million tokens (see ADR-025). `model` is the UPSTREAM
-- model name, `provider` the provider id.
-- Groq: $0.075/$0.30 (gpt-oss-20b) and $0.15/$0.60 (gpt-oss-120b) per 1M input/output tokens,
-- from console.groq.com/docs/models, checked 2026-11-30. Groq publishes no cached-input price,
-- so the full input price is used (conservative). Mock prices are fake so the cost path is
-- testable. Ollama runs locally: its list price is 0.
-- Later changes go in as new dated rows (`pnpm admin price:set`), never as edits to these.

INSERT INTO model_prices
  (provider, model, input_micros_per_mtok, output_micros_per_mtok, cached_input_micros_per_mtok, effective_from)
VALUES
  ('groq', 'openai/gpt-oss-20b', 75000, 300000, 75000, '2026-01-01T00:00:00Z'),
  ('groq', 'openai/gpt-oss-120b', 150000, 600000, 150000, '2026-01-01T00:00:00Z'),
  ('mock', 'mock-small', 1000000, 2000000, 500000, '2026-01-01T00:00:00Z'),
  ('mock', 'mock-large', 5000000, 10000000, 2500000, '2026-01-01T00:00:00Z'),
  ('ollama', 'llama3.2', 0, 0, 0, '2026-01-01T00:00:00Z')
ON CONFLICT DO NOTHING;
