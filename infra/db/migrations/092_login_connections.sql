-- Login is configured per connection, each with its own random id, since these ids appear on the
-- unauthenticated login page. A tenant may have several OIDC connections but one SAML.
-- Deploy this before the server code, which fails on login without it.
-- bootstrap_eligible is set only on existing OIDC connections; new ones default to false.

ALTER TABLE tenant_oidc ADD COLUMN id TEXT;
UPDATE tenant_oidc SET id = gen_random_uuid()::text;
ALTER TABLE tenant_oidc ALTER COLUMN id SET NOT NULL;
ALTER TABLE tenant_oidc DROP CONSTRAINT tenant_oidc_pkey;
ALTER TABLE tenant_oidc ADD PRIMARY KEY (id);
CREATE INDEX tenant_oidc_tenant_idx ON tenant_oidc (tenant_id);
ALTER TABLE tenant_oidc ADD COLUMN sort INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tenant_oidc ADD COLUMN bootstrap_eligible BOOLEAN NOT NULL DEFAULT false;
UPDATE tenant_oidc SET bootstrap_eligible = true;

ALTER TABLE tenant_saml ADD COLUMN id TEXT;
UPDATE tenant_saml SET id = gen_random_uuid()::text;
ALTER TABLE tenant_saml ALTER COLUMN id SET NOT NULL;
ALTER TABLE tenant_saml DROP CONSTRAINT tenant_saml_pkey;
ALTER TABLE tenant_saml ADD PRIMARY KEY (id);
ALTER TABLE tenant_saml ADD CONSTRAINT tenant_saml_tenant_unique UNIQUE (tenant_id);
