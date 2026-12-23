-- Migration 132: tenants.deleted_at, the start of a workspace removal grace period.
-- NULL = active.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
