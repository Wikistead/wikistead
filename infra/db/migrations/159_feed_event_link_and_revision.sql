-- Migration 159: ids for review queue cards. share_link_id is the link a guest action came through
-- (for revoking it); revision_id is the revision a publish or restore produced (for the diff).
-- Both are opaque ids, not returned by /feed.
ALTER TABLE feed_events ADD COLUMN IF NOT EXISTS share_link_id TEXT;
ALTER TABLE feed_events ADD COLUMN IF NOT EXISTS revision_id TEXT;
