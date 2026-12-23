-- A group mapping can name a built-in role: exactly one of role_id and builtin_capability is set.
ALTER TABLE group_role_mappings ALTER COLUMN role_id DROP NOT NULL;
ALTER TABLE group_role_mappings ADD COLUMN builtin_capability TEXT;
ALTER TABLE group_role_mappings ADD CONSTRAINT group_role_mappings_kind
  CHECK ((role_id IS NULL) <> (builtin_capability IS NULL));
-- NULL role_ids never collide, so built-in mappings need a partial unique index.
CREATE UNIQUE INDEX group_role_mappings_builtin_unique
  ON group_role_mappings (tenant_id, group_name, builtin_capability, resource_type, resource_id)
  WHERE builtin_capability IS NOT NULL;
