-- Which deletion paths exist: 'trash_only' (default), 'both' or 'direct_only'. It does not change
-- who may delete.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS delete_mode TEXT NOT NULL DEFAULT 'trash_only';
-- NULL inherits the tenant value.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS delete_mode TEXT NULL;
