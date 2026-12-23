-- Migration 169: personal data exports. A row is both the job and the record of the file, removed
-- by the expiry sweep after seven days.
-- No RLS (the drain claims across workspaces), so request paths must filter on tenant_id and
-- member_sub.
-- `object_name` is not `*_key` so the tenant sweep does not treat it as a storage column.
CREATE TABLE IF NOT EXISTS member_data_exports (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  object_name TEXT,
  size_bytes  BIGINT,
  failure     TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ready_at    TIMESTAMPTZ,
  expires_at  TIMESTAMPTZ,
  claimed_at  TIMESTAMPTZ,
  -- A finished row has an expiry; a pending one does not.
  CONSTRAINT member_data_exports_expiry_by_status CHECK ((status = 'pending') = (expires_at IS NULL)),
  CONSTRAINT member_data_exports_object_when_ready CHECK ((status = 'ready') = (object_name IS NOT NULL))
);

-- One pending export per person per workspace.
CREATE UNIQUE INDEX IF NOT EXISTS member_data_exports_one_pending_idx
  ON member_data_exports (tenant_id, member_sub) WHERE status = 'pending';
-- The person's own lookup.
CREATE INDEX IF NOT EXISTS member_data_exports_member_idx ON member_data_exports (tenant_id, member_sub, created_at DESC);
-- The expiry sweep.
CREATE INDEX IF NOT EXISTS member_data_exports_expiry_idx ON member_data_exports (expires_at) WHERE expires_at IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_data_exports TO app;
