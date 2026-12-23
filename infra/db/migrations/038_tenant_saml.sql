-- Per-tenant SAML SP config, one IdP per tenant. The IdP signing certificate is stored AES-GCM
-- encrypted and never returned. enabled defaults to false so a half-configured IdP has no effect.
CREATE TABLE tenant_saml (
  tenant_id      TEXT NOT NULL REFERENCES tenants(id),
  idp_entity_id  TEXT NOT NULL,                 -- IdP entityID (assertion issuer)
  sso_url        TEXT NOT NULL,                 -- IdP SSO endpoint (SP-initiated redirect/POST)
  idp_cert_enc   TEXT NOT NULL,                 -- IdP signing cert (PEM), AES-GCM encrypted
  sp_entity_id   TEXT NOT NULL,                 -- our SP entityID (= assertion audience)
  acs_url        TEXT NOT NULL,                 -- our ACS URL (= assertion recipient)
  attr_email     TEXT,                          -- SAML attribute → email (NULL = sensible default)
  attr_name      TEXT,                          -- SAML attribute → display name
  attr_groups    TEXT,                          -- SAML attribute → groups (coerced/bounded like the OIDC claim)
  enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id)
);

ALTER TABLE tenant_saml ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_saml FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_saml
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_saml TO app;
