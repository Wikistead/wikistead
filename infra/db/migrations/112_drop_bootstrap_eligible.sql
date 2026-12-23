-- Drop `bootstrap_eligible`, which let a connection's first login become the tenant administrator.
-- That path is gone (the first admin comes from signup or `pnpm tenant:local-admin`). Runs after
-- every writer was removed, since a DROP racing a writer would break it.
ALTER TABLE tenant_oidc DROP COLUMN bootstrap_eligible;
