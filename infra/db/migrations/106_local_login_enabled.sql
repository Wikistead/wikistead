-- Migration 106: whether this tenant offers password sign-in. Local login has no configuration, so
-- the flag sits with the tenant's other login preferences. Off by default: an SSO tenant must not
-- get password sign-in from a migration. While off, invites do not mint credentials.
ALTER TABLE tenant_login_prefs ADD COLUMN IF NOT EXISTS local_login_enabled BOOLEAN NOT NULL DEFAULT FALSE;
