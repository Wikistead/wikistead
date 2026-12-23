-- Set when a space is made public, so it is not crawled by default. A public page is noindex if
-- either this flag or pages.noindex is set.

ALTER TABLE spaces ADD COLUMN noindex BOOLEAN NOT NULL DEFAULT false;
