-- Migration 113: optional API key expiry. NULL means never, so existing keys are unaffected. The
-- tenant's ceiling sits beside `api_key_max_scope`.
ALTER TABLE api_keys ADD COLUMN expires_at timestamptz;
ALTER TABLE tenant_settings ADD COLUMN api_key_max_age_days integer;

-- `expires_at` is read from the same row as `revoked_at`, so the existing partial index serves
-- the verification query.
COMMENT ON COLUMN api_keys.expires_at IS 'NULL = never expires';
COMMENT ON COLUMN tenant_settings.api_key_max_age_days IS 'NULL = no ceiling on requested key lifetime';
