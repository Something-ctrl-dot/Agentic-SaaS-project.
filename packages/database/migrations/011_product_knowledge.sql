-- V2-D: product knowledge corpus for Kai product-fit stage.
-- Append-only. Does not modify migrations 002-010.
--
-- Uses pgvector, already available in the running Postgres image
-- (pgvector/pgvector:pg16 in docker-compose.yml).
--
-- Shared catalog: product_chunks is intentionally vendor-wide, not
-- per-tenant. RLS is NOT enabled here. Write privileges are REVOKEd
-- from app_user; ingestion runs under dispatcher_role via the CLI seeder.
-- SELECT is granted to app_user for read access from activities.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS app.product_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  section TEXT,
  chunk_text TEXT NOT NULL,
  source_document TEXT NOT NULL,
  source_url TEXT,
  chunk_index INTEGER NOT NULL,
  embedding vector(768),
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT product_chunks_chunk_text_nonempty
    CHECK (length(trim(chunk_text)) > 0),
  CONSTRAINT product_chunks_product_id_nonempty
    CHECK (length(trim(product_id)) > 0),
  CONSTRAINT product_chunks_chunk_index_nonnegative
    CHECK (chunk_index >= 0),
  CONSTRAINT product_chunks_product_chunk_unique
    UNIQUE (product_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_product_chunks_product
  ON app.product_chunks(product_id);
CREATE INDEX IF NOT EXISTS idx_product_chunks_section
  ON app.product_chunks(section);
CREATE INDEX IF NOT EXISTS idx_product_chunks_embedding
  ON app.product_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

GRANT SELECT ON app.product_chunks TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.product_chunks TO dispatcher_role;
REVOKE INSERT, UPDATE, DELETE ON app.product_chunks FROM app_user;
