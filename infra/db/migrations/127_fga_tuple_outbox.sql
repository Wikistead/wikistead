-- Migration 127: queue for permission tuple deletes. Member removal must commit even if OpenFGA is
-- down, so the delete is recorded in the same transaction, run after commit, and the row removed
-- on success. This also covers a crash between commit and the call. Failing rows are kept and
-- reported, never dropped.
-- No RLS: drained by a worker with no tenant.
CREATE TABLE IF NOT EXISTS fga_tuple_outbox (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL,
  -- Separate columns, not JSON, so the queue is readable and searchable by subject.
  subject     TEXT NOT NULL,
  relation    TEXT NOT NULL,
  object      TEXT NOT NULL,
  claimed_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- FIFO claim order.
CREATE INDEX IF NOT EXISTS fga_tuple_outbox_due_idx ON fga_tuple_outbox (created_at) WHERE claimed_at IS NULL;
-- Data-subject erasure searches by subject.
CREATE INDEX IF NOT EXISTS fga_tuple_outbox_subject_idx ON fga_tuple_outbox (subject);
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE fga_tuple_outbox TO app;
