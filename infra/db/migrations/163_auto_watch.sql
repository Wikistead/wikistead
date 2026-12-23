-- Migration 163: auto-watch pages a member creates or first publishes. `auto_watch` is the
-- member's switch. auto_watch_marks records that it already fired, so an explicit unwatch is not
-- undone by the next edit.
ALTER TABLE members ADD COLUMN IF NOT EXISTS auto_watch BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS auto_watch_marks (
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub TEXT NOT NULL,
  page_id    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, member_sub, page_id),
  FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS auto_watch_marks_page_idx ON auto_watch_marks (page_id);

ALTER TABLE auto_watch_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE auto_watch_marks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON auto_watch_marks;
CREATE POLICY tenant_isolation ON auto_watch_marks
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, DELETE ON TABLE auto_watch_marks TO app;
