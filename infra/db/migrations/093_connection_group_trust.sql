-- Group claims drive roles and admin mappings, so each connection must be trusted to assert them.
-- New connections default to false; existing ones keep true. The platform login, configured by
-- environment, is always trusted.
ALTER TABLE tenant_oidc ADD COLUMN trust_groups BOOLEAN NOT NULL DEFAULT false;
UPDATE tenant_oidc SET trust_groups = true;
ALTER TABLE tenant_saml ADD COLUMN trust_groups BOOLEAN NOT NULL DEFAULT false;
UPDATE tenant_saml SET trust_groups = true;
