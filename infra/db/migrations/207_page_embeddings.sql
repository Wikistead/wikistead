-- Migration 207: one embedding per published page, with model and content hash. Reindexing reuses
-- it, and a change of either triggers re-embedding. Stored as little-endian float32 (no pgvector
-- needed).
CREATE TABLE IF NOT EXISTS page_embeddings (
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  page_id      TEXT NOT NULL,
  model        TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  vector       BYTEA NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, page_id),
  FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE page_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_embeddings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON page_embeddings;
CREATE POLICY tenant_isolation ON page_embeddings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE page_embeddings TO app;
