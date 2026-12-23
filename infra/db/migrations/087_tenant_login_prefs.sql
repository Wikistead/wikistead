-- Lets a tenant turn off the shared platform login. The admin route allows that only while the
-- tenant's own OIDC or SAML IdP is enabled and verified, and it is rechecked at read time.
-- No row means platform login is allowed as the deployment configures it.
CREATE TABLE tenant_login_prefs (
  tenant_id                TEXT NOT NULL REFERENCES tenants(id),
  platform_login_disabled  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id)
);

ALTER TABLE tenant_login_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_login_prefs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_login_prefs
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_login_prefs TO app;
