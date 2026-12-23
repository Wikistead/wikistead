-- Lets a public page ask not to be indexed. The public API returns the flag so the client can
-- render the robots meta tag.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS noindex BOOLEAN NOT NULL DEFAULT FALSE;
