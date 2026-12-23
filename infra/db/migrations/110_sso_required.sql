-- Migration 110: the SSO-required setting and its exemptions. While on and a federated method is
-- effective, only OIDC and SAML sign-in are offered. It lapses when no federated method is
-- effective, without changing stored data. Off by default.
ALTER TABLE tenant_login_prefs ADD COLUMN IF NOT EXISTS sso_required BOOLEAN NOT NULL DEFAULT FALSE;

-- Members who may still use a password while SSO is required. Signing in also needs a
-- local_credentials row. Exemptions are only consulted while the setting is in force: during a
-- lapse every credential holder is admitted, so revoking an exemption does not remove the
-- password (see DELETE /members/:sub/password-setup).
CREATE TABLE IF NOT EXISTS sso_exemptions (
  tenant_id  TEXT NOT NULL,
  member_sub TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, member_sub)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sso_exemptions TO app;
ALTER TABLE sso_exemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sso_exemptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sso_exemptions_tenant ON sso_exemptions;
CREATE POLICY sso_exemptions_tenant ON sso_exemptions
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
