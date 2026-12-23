-- Results of a page's :::query blocks, resolved once at publish as user:anonymous so public and
-- guest views never query per viewer. published_md keeps the directive.
-- Shape: {"v":1,"blocks":[{"spec":"...","results":[{"id":"...","title":"..."}]}]}, in document order.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS published_query_snapshot JSONB;
