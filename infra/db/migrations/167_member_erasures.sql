-- Migration 167: account erasure.
-- 1. Erasure replaces the subject in authorship columns with `wdel_<uuid>`. These tables are
--    append-only for `app`, so grant UPDATE on just the attribution column.
GRANT UPDATE (created_by) ON TABLE revisions TO app;
GRANT UPDATE (actor) ON TABLE checkbox_events TO app;
GRANT UPDATE (actor) ON TABLE seat_change_log TO app;

-- 2. One row per erasure. `pending_sub` holds the subject only until tuple and search cleanup is
-- confirmed, and is cleared when completed_at is set. The tombstone is never stored, so nothing
-- links the two.
CREATE TABLE IF NOT EXISTS member_erasures (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  pending_sub  TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CHECK ((completed_at IS NULL) = (pending_sub IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS member_erasures_pending_idx ON member_erasures (tenant_id) WHERE completed_at IS NULL;

ALTER TABLE member_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_erasures FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_erasures;
CREATE POLICY tenant_isolation ON member_erasures
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE ON TABLE member_erasures TO app;
