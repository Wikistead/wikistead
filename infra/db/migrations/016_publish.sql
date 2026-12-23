-- Draft and published versions. pages.ydoc is the live draft; viewers, search, export and public
-- rendering read published_md so drafts never leak. published_revision_id has no FK so that
-- revision pruning is not blocked. NULL means never published.
ALTER TABLE pages
  ADD COLUMN IF NOT EXISTS published_md          TEXT,
  ADD COLUMN IF NOT EXISTS published_revision_id TEXT,
  ADD COLUMN IF NOT EXISTS published_at          TIMESTAMPTZ;
