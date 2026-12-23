-- Tenant-level AI opt-in. Sending data to a provider needs both an operator-configured provider
-- and this flag, so it defaults to false. It is read on every request, never cached.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN NOT NULL DEFAULT false;
