-- Migration 218: create a personal space once per workspace, for its creator only.
--
-- The first administrator to sign in gets the personal space, and this flag is cleared in the same
-- transaction. Nothing sets it back, so a deleted personal space is not recreated. Existing workspaces
-- start at false; new rows default to true.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS personal_space_pending BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE tenants ALTER COLUMN personal_space_pending SET DEFAULT true;
