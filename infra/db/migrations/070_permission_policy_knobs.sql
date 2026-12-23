-- Creation policies only narrow what FGA already allows.
-- 'members' | 'admins': who may create shared spaces.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS space_creation_policy TEXT NOT NULL DEFAULT 'members';
-- 'editors' | 'managers': who may add pages to this space, by any route.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS page_creation_policy TEXT NOT NULL DEFAULT 'editors';
