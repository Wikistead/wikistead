-- Migration 133: per-member mail language. NULL falls back to the tenant default, then 'en'
-- (resolveMailLocale).
ALTER TABLE members ADD COLUMN IF NOT EXISTS locale TEXT;
