-- Migration 129: additional sign-in identities per member. An identity is added without changing
-- `members.sub`; members are never merged.
-- Keyed by (tenant, connection, external subject), not issuer, since two connections may share an
-- issuer. Uniqueness keeps login deterministic.
-- No FK on connection_id (it spans two tables plus 'platform' and 'local'), so the application
-- cascades connection deletes. Frozen members keep their links.
CREATE TABLE IF NOT EXISTS member_identities (
  id               TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id),
  connection_id    TEXT NOT NULL,
  external_subject TEXT NOT NULL,
  member_sub       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE,
  -- One external identity resolves to exactly one member.
  UNIQUE (tenant_id, connection_id, external_subject)
);

-- A member's links. Sign-in lookup uses the UNIQUE index.
CREATE INDEX IF NOT EXISTS idx_member_identities_member
  ON member_identities (tenant_id, member_sub);

ALTER TABLE member_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_identities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_identities;
CREATE POLICY tenant_isolation ON member_identities
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_identities TO app;
