-- "Has unpublished changes" flag, so the page tree need not decode every draft. A draft save sets
-- it even if the text equals the published one (never a false negative); publish and restore
-- clear it.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS has_unpublished_changes BOOLEAN NOT NULL DEFAULT false;
