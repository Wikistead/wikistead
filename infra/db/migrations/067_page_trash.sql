-- Soft delete. These columns drive the trash UI and retention sweep; authorization uses the FGA
-- trashed marker. A trashed page and its descendants share deleted_root_id, and restore or purge
-- act on that set, leaving separately trashed subtrees alone.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS deleted_by TEXT;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS deleted_root_id TEXT;

-- Used by the trash listing and the retention sweep.
CREATE INDEX IF NOT EXISTS pages_trash_root_idx ON pages (deleted_root_id) WHERE deleted_root_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pages_trash_space_idx ON pages (space_id, deleted_at) WHERE deleted_at IS NOT NULL;
