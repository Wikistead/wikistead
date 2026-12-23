-- Search outbox. An entry is written in the same transaction as any change to view permissions,
-- so the reindex is not lost if Meilisearch is down. It is deleted only after Meilisearch confirms
-- (at-least-once; upsert and delete are idempotent). A global queue, so no RLS.
CREATE TABLE IF NOT EXISTS search_outbox (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL,
  page_id     TEXT NOT NULL,
  operation   TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE ON TABLE search_outbox TO app;
