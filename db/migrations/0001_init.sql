-- Initial schema; see docs/DATABASE_DESIGN.md. Money is bigint micro-dollars.

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  plan text NOT NULL CHECK (plan IN ('free', 'pro', 'demo', 'internal')),
  monthly_budget_micros bigint NOT NULL CHECK (monthly_budget_micros >= 0),
  prompt_logging boolean NOT NULL DEFAULT false,
  cache_exact boolean NOT NULL DEFAULT true,
  cache_semantic boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  key_hash bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
  prefix text NOT NULL,
  name text,
  rpm integer NOT NULL CHECK (rpm > 0),
  burst integer NOT NULL CHECK (burst > 0),
  debug_trace boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX api_keys_tenant_id_idx ON api_keys (tenant_id);

CREATE TABLE model_prices (
  provider text NOT NULL,
  model text NOT NULL,
  input_micros_per_mtok bigint NOT NULL CHECK (input_micros_per_mtok >= 0),
  output_micros_per_mtok bigint NOT NULL CHECK (output_micros_per_mtok >= 0),
  cached_input_micros_per_mtok bigint NOT NULL CHECK (cached_input_micros_per_mtok >= 0),
  effective_from timestamptz NOT NULL,
  PRIMARY KEY (provider, model, effective_from)
);

CREATE TABLE usage (
  id bigint GENERATED ALWAYS AS IDENTITY,
  ts timestamptz NOT NULL,
  request_id text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  key_id uuid NOT NULL REFERENCES api_keys (id),
  provider text,
  model text,
  route text,
  input_tokens integer,
  output_tokens integer,
  cached_input_tokens integer,
  usage_estimated boolean NOT NULL DEFAULT false,
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  ttft_ms integer,
  latency_ms integer NOT NULL,
  overhead_ms integer,
  status integer NOT NULL,
  cache text CHECK (cache IN ('hit', 'semantic', 'miss', 'bypass')),
  fallback boolean NOT NULL DEFAULT false,
  attempts smallint NOT NULL DEFAULT 1,
  client_aborted boolean NOT NULL DEFAULT false,
  error_code text,
  PRIMARY KEY (id, ts),
  UNIQUE (request_id, ts)
) PARTITION BY RANGE (ts);

CREATE INDEX usage_tenant_ts_idx ON usage (tenant_id, ts);
CREATE INDEX usage_ts_brin_idx ON usage USING brin (ts);

CREATE TABLE usage_default PARTITION OF usage DEFAULT;

-- Idempotent: creates usage_yYYYYmMM for the current UTC month through `months_ahead` months
-- ahead. Rows already sitting in usage_default for a missing month are moved into the new
-- partition first (Postgres refuses to attach or create a partition that overlaps them).
CREATE FUNCTION gk_ensure_usage_partitions(months_ahead integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  first_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  month_start timestamp;
  lo timestamptz;
  hi timestamptz;
  part text;
  i integer;
BEGIN
  IF months_ahead < 0 THEN
    RAISE EXCEPTION 'months_ahead must be >= 0';
  END IF;
  FOR i IN 0..months_ahead LOOP
    month_start := first_month + make_interval(months => i);
    lo := month_start AT TIME ZONE 'UTC';
    hi := (month_start + interval '1 month') AT TIME ZONE 'UTC';
    part := 'usage_y' || to_char(month_start, 'YYYY') || 'm' || to_char(month_start, 'MM');
    IF to_regclass(format('%I', part)) IS NULL THEN
      -- Block concurrent writers to the default partition while its rows for this month move.
      LOCK TABLE usage_default IN SHARE ROW EXCLUSIVE MODE;
      EXECUTE format('CREATE TABLE %I (LIKE usage INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
      EXECUTE format(
        'WITH moved AS (DELETE FROM usage_default WHERE ts >= %L AND ts < %L RETURNING *) '
        'INSERT INTO %I SELECT * FROM moved',
        lo, hi, part
      );
      EXECUTE format(
        'ALTER TABLE usage ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)',
        part, lo, hi
      );
    END IF;
  END LOOP;
END;
$$;

SELECT gk_ensure_usage_partitions(3);
