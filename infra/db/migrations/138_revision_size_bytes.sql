-- Migration 138: revisions.size_bytes for the storage quota (attachments plus revision bodies).
-- Existing rows are filled by apps/server/src/scripts/revisions-size-backfill.ts. The indexes
-- keep the per-tenant SUM cheap; the revisions one allows an index-only scan.
ALTER TABLE revisions ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
GRANT UPDATE (size_bytes) ON TABLE revisions TO app;

CREATE INDEX IF NOT EXISTS idx_revisions_tenant_size ON revisions (tenant_id) INCLUDE (size_bytes);
CREATE INDEX IF NOT EXISTS idx_attachments_tenant_id ON attachments (tenant_id);
