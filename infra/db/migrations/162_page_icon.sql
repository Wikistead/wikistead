-- Migration 162: page icon (one emoji), derived at publish from the `icon:` frontmatter field.
-- The Markdown stays the source of truth.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS icon TEXT;
