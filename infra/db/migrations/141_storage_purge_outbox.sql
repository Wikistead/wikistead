-- Migration 141: queue of storage objects to delete, written when the owning row is deleted.
-- Deletion waits out a grace period so a database restore can still find the object.
-- 'producer' rows are enqueued with the row delete; 'inventory' rows come from a one-off operator
-- scan and are re-checked before deletion.
-- No RLS. Only inventory icon/avatar rows lack a tenant_id; the script drains those itself, using
-- attempts/next_attempt_at so a failing row is eventually dropped.
CREATE TABLE IF NOT EXISTS storage_purge_outbox (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT,
  kind            TEXT NOT NULL CHECK (kind IN ('attachment', 'space_icon', 'member_avatar')),
  s3_key          TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('producer', 'inventory')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT storage_purge_outbox_tenant_id_shape CHECK (
    (tenant_id IS NOT NULL) OR (source = 'inventory' AND kind IN ('space_icon', 'member_avatar'))
  )
);
CREATE INDEX IF NOT EXISTS storage_purge_outbox_due_idx ON storage_purge_outbox (created_at) WHERE claimed_at IS NULL;
-- For the inventory script's claim and backoff query.
CREATE INDEX IF NOT EXISTS storage_purge_outbox_inventory_claim_idx ON storage_purge_outbox (claimed_at, next_attempt_at) WHERE source = 'inventory';
-- Keeps a re-run of the inventory scan from duplicating rows. COALESCE because NULLs do not
-- compare equal in a unique index.
CREATE UNIQUE INDEX IF NOT EXISTS storage_purge_outbox_inventory_dedupe_idx
  ON storage_purge_outbox (kind, s3_key, COALESCE(tenant_id, ''))
  WHERE source = 'inventory';
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE storage_purge_outbox TO app;
