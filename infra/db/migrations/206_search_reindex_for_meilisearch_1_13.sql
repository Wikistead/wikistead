-- Migration 206: the Meilisearch 1.13 upgrade starts with an empty index, so enqueue a reindex of
-- every live page. This also backfills page vectors once an embedder is configured. Drafts are
-- included (indexed for their creator); upserts are idempotent.
INSERT INTO search_outbox (tenant_id, page_id, operation)
SELECT p.tenant_id, p.id, 'upsert'
FROM pages p
WHERE p.deleted_at IS NULL;
