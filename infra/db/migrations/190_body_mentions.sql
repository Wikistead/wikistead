-- Migration 190: notify newly added @mentions on publish.
-- mention_scan_outbox hands candidates from the publish transaction to the view check, which must
-- run after commit (the page#space tuple is written then). Global queue, ids only, no RLS.
CREATE TABLE IF NOT EXISTS mention_scan_outbox (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT NOT NULL,
  page_id         TEXT NOT NULL,
  revision_id     TEXT NOT NULL,
  actor_sub       TEXT NOT NULL,
  member_ids      TEXT[] NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mention_scan_outbox_claim_idx ON mention_scan_outbox (claimed_at, next_attempt_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE mention_scan_outbox TO app;

-- mention_notices records who was told about which page. A conditional upsert stops two drains
-- notifying twice and enforces the 24-hour cool-down. Written only after the view check.
CREATE TABLE IF NOT EXISTS mention_notices (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  page_id     TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  notified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, page_id, member_id)
);
ALTER TABLE mention_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE mention_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mention_notices
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE mention_notices TO app;

-- Source of a `mention` event. NULL means comment, so the previous release stays correct.
ALTER TABLE feed_events ADD COLUMN IF NOT EXISTS mention_source TEXT
  CHECK (mention_source IN ('comment', 'body'));
