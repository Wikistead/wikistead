-- Tenant abuse filter applied at publish. Off by default (NULL ratio, empty word list).
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_shrink_ratio REAL; -- NULL = mass-delete detection off
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_banned_words TEXT[] NOT NULL DEFAULT '{}';
