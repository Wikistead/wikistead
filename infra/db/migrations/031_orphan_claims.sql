-- A tenant admin's temporary claim on an orphaned private draft. The FGA model has no expiring
-- user condition, so a sweep enforces expires_at and revokes the granted manage tuple.
-- One active claim per page.
CREATE TABLE orphan_claims (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  page_id     TEXT NOT NULL,
  admin_sub   TEXT NOT NULL,                 -- the tenant#admin holding the temp grant
  claimed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,          -- the sweep revokes the grant past this
  PRIMARY KEY (tenant_id, page_id),
  FOREIGN KEY (tenant_id, page_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE orphan_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE orphan_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orphan_claims
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orphan_claims TO app;
