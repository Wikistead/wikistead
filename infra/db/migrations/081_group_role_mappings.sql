-- Declarative group to role mappings and a default role (RLS as in 001_tenants.sql).

-- A mapping owns a role assignment for group:<id>#member, and deleting it unassigns. The group is
-- matched by name, so renaming it at the IdP orphans the mapping; the console flags that.
CREATE TABLE group_role_mappings (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  group_name    TEXT NOT NULL,
  role_id       TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,               -- 'space' | 'tenant'
  resource_id   TEXT NOT NULL,
  -- The assignment owned by this mapping. NULL only between the two writes of one transaction.
  assignment_id TEXT REFERENCES role_assignments(id) ON DELETE SET NULL,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, group_name, role_id, resource_type, resource_id)
);
CREATE INDEX group_role_mappings_tenant ON group_role_mappings (tenant_id);

ALTER TABLE group_role_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_role_mappings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_role_mappings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE group_role_mappings TO app;

-- How an assignment was made: 'manual', 'mapping' or 'default'. Manual wins: the default role
-- evaluator never overrides a manual row or deletes one it does not own.
ALTER TABLE role_assignments ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'manual';

-- Only admins with admin_origin 'mapping' are removed when they leave the group; manual admins
-- are never demoted.
ALTER TABLE members ADD COLUMN IF NOT EXISTS admin_origin TEXT NOT NULL DEFAULT 'manual';

-- Tenant-scope custom role given to members that no mapping matched. NULL = none.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS default_role_id TEXT REFERENCES roles(id) ON DELETE SET NULL;
