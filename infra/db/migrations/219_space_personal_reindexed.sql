-- Records when a personal space's pages were reindexed after its owner-only marker was written.
--
-- The marker (`space#personal@user:*`) lives in OpenFGA and the reindex intents in search_outbox, so they
-- cannot commit together. The reconciler writes the marker, then queues the reindex and sets this column in
-- one transaction; a NULL column means the space is reindexed again, so search never keeps stale viewers.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS personal_reindexed_at TIMESTAMPTZ;
