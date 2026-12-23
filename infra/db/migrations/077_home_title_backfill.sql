-- Set space home page titles to the bare space name; the localized "Home" suffix is added by the
-- UI. Older rows stored the suffix and showed it twice.
UPDATE pages p
SET title = s.name
FROM spaces s
WHERE s.home_page_id = p.id
  AND s.tenant_id = p.tenant_id
  AND p.title IS DISTINCT FROM s.name;

-- The title is indexed, so enqueue a reindex through search_outbox.
INSERT INTO search_outbox (tenant_id, page_id, operation)
SELECT p.tenant_id, p.id, 'upsert'
FROM pages p
JOIN spaces s ON s.home_page_id = p.id AND s.tenant_id = p.tenant_id
WHERE p.published_at IS NOT NULL   -- drafts are not indexed for members
  AND p.deleted_root_id IS NULL;   -- trashed pages have no search doc
