-- New revisions store their Y.Doc bytes in object storage and keep only the key; older rows keep
-- the inline ydoc. The constraint guarantees every row has one of the two.
ALTER TABLE revisions ADD COLUMN IF NOT EXISTS ydoc_key TEXT;
ALTER TABLE revisions ALTER COLUMN ydoc DROP NOT NULL;
ALTER TABLE revisions ADD CONSTRAINT revisions_ydoc_source_present
  CHECK (ydoc IS NOT NULL OR ydoc_key IS NOT NULL);
