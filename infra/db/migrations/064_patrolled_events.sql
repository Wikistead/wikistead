-- Shared "patrolled" (reviewed) marks on the Recent Changes feed. Marking upserts, unmarking
-- deletes.
CREATE TABLE IF NOT EXISTS patrolled_events (
  tenant_id      TEXT NOT NULL,
  feed_event_id  TEXT NOT NULL REFERENCES feed_events(id) ON DELETE CASCADE,
  patrolled_by   TEXT NOT NULL,          -- the member sub who marked it
  patrolled_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, feed_event_id)
);

ALTER TABLE patrolled_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patrolled_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON patrolled_events
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE patrolled_events TO app;
