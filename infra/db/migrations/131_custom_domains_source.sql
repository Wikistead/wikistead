-- Migration 131: how a custom domain was verified. Domains added by `local-admin --domain` have no
-- TXT record, so the liveness sweep skips rows with source = 'shell' only; existing rows default
-- to 'dns'.
-- Namespace-promoted tenants do not get this column (migrate.ts does not reach ns_ schemas), so
-- callers check for it.
ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'dns';
