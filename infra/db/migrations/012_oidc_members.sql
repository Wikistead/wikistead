-- Per-tenant OIDC config and members.
-- Authenticating at the IdP proves identity only. Membership is a separate grant (a members row
-- plus the FGA tuple), and login never creates it.

-- tenant_oidc: one IdP config per tenant.
-- client_secret is AES-GCM encrypted at rest and never sent to the browser.
CREATE TABLE tenant_oidc (
  tenant_id          TEXT NOT NULL REFERENCES tenants(id),
  issuer             TEXT NOT NULL,                 -- OIDC issuer URL (discovery base)
  client_id          TEXT NOT NULL,
  client_secret_enc  TEXT,                          -- base64 AES-GCM, NULL = public client
  scopes             TEXT NOT NULL DEFAULT 'openid email profile',
  redirect_uri       TEXT NOT NULL,                 -- exact match enforced in the flow
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id)
);

ALTER TABLE tenant_oidc ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_oidc FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_oidc
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_oidc TO app;

-- members: provisioned tenant members.
-- sub is the IdP subject claim, unique within a tenant.
CREATE TABLE members (
  id           TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  sub          TEXT NOT NULL,                       -- IdP subject (OIDC `sub`)
  email        TEXT,
  display_name TEXT,
  role         TEXT NOT NULL DEFAULT 'member',      -- 'admin' | 'member'
  groups       TEXT[] NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),                            -- composite FK target
  UNIQUE (tenant_id, sub)                            -- natural key for login upsert
);

ALTER TABLE members ENABLE ROW LEVEL SECURITY;
ALTER TABLE members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON members
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE members TO app;
