-- Page version history. Each revision stores a full copy of the Y.Doc state.
-- Restoring rewrites the text by delete and insert, so Yjs tombstones make pages.ydoc grow with
-- repeated restores.
CREATE TABLE IF NOT EXISTS revisions (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL,
  page_id     TEXT NOT NULL,
  ydoc        BYTEA NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  created_by  TEXT,           -- "user:{userId}" | "guest:{shareLinkId}" | NULL
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON revisions
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, DELETE ON TABLE revisions TO app;
