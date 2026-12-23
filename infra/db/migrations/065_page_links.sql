-- Outbound links of each page's published content, rebuildable from published_md.
-- It holds no titles or permissions, so queries must view-check both ends. type is 'link',
-- 'embed', 'tag' or 'autolink'.
CREATE TABLE IF NOT EXISTS page_links (
  tenant_id     TEXT NOT NULL,
  from_page_id  TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  to_page_id    TEXT NOT NULL,  -- not an FK: the target may not exist
  type          TEXT NOT NULL,  -- 'link' | 'embed' | 'tag' | 'autolink'
  PRIMARY KEY (tenant_id, from_page_id, to_page_id, type)
);

-- Reverse lookup for backlinks.
CREATE INDEX IF NOT EXISTS page_links_to_idx ON page_links (tenant_id, to_page_id);

ALTER TABLE page_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_links
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE page_links TO app;
