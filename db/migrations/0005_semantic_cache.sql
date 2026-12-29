-- Semantic response cache (Week 3). pgvector must be available; Neon and the pgvector docker image both are.
-- No prompt text is stored (privacy): a row is the embedding plus the response entry.
-- embedding is fixed at 768 dims (ADR-011); another model/width needs a new column and re-embedding.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE semantic_cache (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  model text NOT NULL,
  context_hash bytea NOT NULL CHECK (octet_length(context_hash) = 32),
  embedding_model text NOT NULL,
  embedding vector(768) NOT NULL,
  response jsonb NOT NULL,
  hits integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX semantic_cache_embedding_idx ON semantic_cache USING hnsw (embedding vector_cosine_ops);
CREATE INDEX semantic_cache_scope_idx ON semantic_cache (tenant_id, model, context_hash, embedding_model);
CREATE INDEX semantic_cache_expires_idx ON semantic_cache (expires_at);
