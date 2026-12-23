-- Migration 130: group claims per connection. Each login writes only its own connection's groups,
-- and `members.groups` is their union, so signing in through one connection no longer erases
-- another's groups (`recordConnectionGroups` in group-sync.ts).
-- No FK on connection_id, as in 129; deleting a connection removes its rows in the same
-- transaction.
CREATE TABLE IF NOT EXISTS member_connection_groups (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  connection_id TEXT NOT NULL,
  member_sub    TEXT NOT NULL,
  groups        TEXT[] NOT NULL DEFAULT '{}',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, connection_id, member_sub),
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE
);

-- The union recompute reads by (tenant, member).
CREATE INDEX IF NOT EXISTS idx_member_connection_groups_member
  ON member_connection_groups (tenant_id, member_sub);

-- Revoking trust_groups reads by (tenant, connection).
CREATE INDEX IF NOT EXISTS idx_member_connection_groups_connection
  ON member_connection_groups (tenant_id, connection_id);

ALTER TABLE member_connection_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_connection_groups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_connection_groups;
CREATE POLICY tenant_isolation ON member_connection_groups
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_connection_groups TO app;
