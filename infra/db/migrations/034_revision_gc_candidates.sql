-- Orphan candidates for the revision GC. A blob with no live revisions.ydoc_key is marked first
-- and deleted only on a later run after a grace period, so a blob whose row is not yet committed
-- is never removed. Admin-only, so no RLS or grant.
CREATE TABLE revision_gc_candidates (
  ydoc_key   TEXT PRIMARY KEY,             -- the storage key seen with no live DB pointer
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);
