-- The page's Y.Doc, the source of truth for its content. Written by the collab server under RLS;
-- the existing pages policy covers the new column.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS ydoc BYTEA;
