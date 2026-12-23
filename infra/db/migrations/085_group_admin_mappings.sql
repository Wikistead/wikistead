-- IdP group to tenant admin mappings (RLS as in 001_tenants.sql). Tenant admin is built in, so it
-- does not fit group_role_mappings. It is never an FGA group leaf: admin is materialised per user
-- at login, with members.admin_origin marking it so it can be found and revoked.
CREATE TABLE group_admin_mappings (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  group_name TEXT NOT NULL,          -- IdP group name, as in members.groups[]
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, group_name)
);
CREATE INDEX group_admin_mappings_tenant ON group_admin_mappings (tenant_id);

ALTER TABLE group_admin_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_admin_mappings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_admin_mappings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE group_admin_mappings TO app;

-- For the sweep that scans materialised admins across tenants.
CREATE INDEX IF NOT EXISTS members_admin_origin_mapping
  ON members (tenant_id) WHERE role = 'admin' AND admin_origin = 'mapping';
