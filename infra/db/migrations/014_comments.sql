-- Page-level and inline comments, stored outside the page's Y.Text.
-- An inline thread keeps opaque Yjs RelativePositions that only the client resolves; quoted_text
-- is shown if the anchored text is deleted.
-- Authorization derives from the page's FGA relations, so comments create no tuples.

CREATE TABLE comment_threads (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL,
  page_id      TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'inline')),
  anchor_start BYTEA,                                  -- encoded Yjs RelativePosition (NULL for page kind)
  anchor_end   BYTEA,
  quoted_text  TEXT,                                   -- snapshot of anchored text (display + anchor-lost fallback)
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by  TEXT,
  resolved_at  TIMESTAMPTZ,
  UNIQUE (tenant_id, id),                              -- composite FK target
  FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX comment_threads_page_idx ON comment_threads (tenant_id, page_id, status);

CREATE TABLE comments (
  id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL,
  thread_id  TEXT NOT NULL,
  body       TEXT NOT NULL,
  author_sub TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  edited_at  TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,                              -- soft delete; the thread keeps its shape
  FOREIGN KEY (tenant_id, thread_id) REFERENCES comment_threads(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX comments_thread_idx ON comments (tenant_id, thread_id, created_at);

ALTER TABLE comment_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE comment_threads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON comment_threads
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE comment_threads TO app;

ALTER TABLE comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE comments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON comments
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE comments TO app;
