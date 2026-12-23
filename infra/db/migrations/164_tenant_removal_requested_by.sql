-- Migration 164: who requested a workspace's removal. Written together with `deleted_at`.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS deletion_requested_by TEXT;
