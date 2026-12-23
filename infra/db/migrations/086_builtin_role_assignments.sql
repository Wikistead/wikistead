-- Built-in grants get role_assignments rows too, so provenance and group mappings work for them.
-- Built-in roles have no roles row, so the row stores the capability instead of a role_id.
ALTER TABLE role_assignments ALTER COLUMN role_id DROP NOT NULL;
ALTER TABLE role_assignments ADD COLUMN IF NOT EXISTS builtin_capability TEXT;

-- Exactly one of the two columns is set.
ALTER TABLE role_assignments ADD CONSTRAINT role_assignments_one_kind
  CHECK ((role_id IS NOT NULL) <> (builtin_capability IS NOT NULL));

-- NULL role_ids never collide in the unique constraint from 072, so built-in rows need their own
-- partial unique index.
CREATE UNIQUE INDEX role_assignments_builtin_unique
  ON role_assignments (tenant_id, builtin_capability, resource_type, resource_id, principal)
  WHERE builtin_capability IS NOT NULL;

-- No backfill: FGA is the source of truth and listing and revoking read tuples. Rebuilding rows
-- from tuples could record grants nobody made.
