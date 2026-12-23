-- Tenant-wide switch for the anonymous public surface, off by default: every public route returns
-- 404 until an admin turns it on. It is checked at read time, so turning it off keeps the
-- user:* grants and turning it back on restores the pages.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS public_enabled BOOLEAN NOT NULL DEFAULT false;
