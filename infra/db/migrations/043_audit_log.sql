-- Audit log and its transactional outbox. The audit intent is written in the same transaction as
-- the operation, so no operation goes unrecorded. A drain appends it to audit_log with a
-- per-tenant hash chain. The outbox is a global queue without RLS.
CREATE TABLE IF NOT EXISTS audit_outbox (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL,
  actor       TEXT NOT NULL,            -- 'user:<sub>' | 'operator:<id>' | 'scim' | 'system'
  action      TEXT NOT NULL,            -- e.g. 'member.removed'
  target      TEXT NOT NULL DEFAULT '', -- resource ref, e.g. 'page:<id>'
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_outbox_claim_idx ON audit_outbox (claimed_at, created_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE audit_outbox TO app;

-- Append-only: the app role has no UPDATE or DELETE, and the hash chain detects changes made
-- out of band. seq is the per-tenant position; the unique source_id (outbox id) makes a re-drain
-- idempotent.
CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  seq         BIGINT NOT NULL,
  source_id   TEXT NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL DEFAULT '',
  at          TIMESTAMPTZ NOT NULL,
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, source_id)
);
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT ON TABLE audit_log TO app;
