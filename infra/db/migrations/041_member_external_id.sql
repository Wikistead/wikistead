-- SCIM externalId, which makes provisioning idempotent. A SCIM member's sub is set to the same
-- value the IdP sends at login, so both resolve to one identity. NULL for other members.
ALTER TABLE members ADD COLUMN IF NOT EXISTS external_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS members_tenant_external_id_uq
  ON members (tenant_id, external_id) WHERE external_id IS NOT NULL;
