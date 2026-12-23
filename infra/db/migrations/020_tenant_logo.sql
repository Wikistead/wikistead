-- Tenant logo. The bytes live in S3 under a server-generated, tenant-scoped key. Reads are
-- public; writes need admin and the entitlement.

ALTER TABLE tenant_settings ADD COLUMN logo_key TEXT;
ALTER TABLE tenant_settings ADD COLUMN logo_content_type TEXT;
