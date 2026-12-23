-- Tags from the frontmatter of published content, one row per (page, tag); derived data.
-- Reads must view-check each page so hidden pages affect neither lists nor counts.
-- tag is the lowercased key, display keeps the original casing.
CREATE TABLE IF NOT EXISTS page_tags (
  tenant_id TEXT NOT NULL,
  page_id   TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  tag       TEXT NOT NULL,
  display   TEXT NOT NULL,
  PRIMARY KEY (tenant_id, page_id, tag)
);

-- Pages with a given tag.
CREATE INDEX IF NOT EXISTS page_tags_tag_idx ON page_tags (tenant_id, tag);

ALTER TABLE page_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_tags FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_tags
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE page_tags TO app;
