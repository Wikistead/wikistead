-- The id_token claim that carries the user's groups; NULL means 'groups'. Login never creates
-- membership, so this only affects existing members.
ALTER TABLE tenant_oidc ADD COLUMN groups_claim TEXT;
