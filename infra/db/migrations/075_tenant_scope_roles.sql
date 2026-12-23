-- 1. roles.scope: 'resource' (page and space capabilities) or 'tenant' (tenant actions such as
-- createSpaces). Fixed at creation.
ALTER TABLE roles ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'resource';
ALTER TABLE roles ADD CONSTRAINT roles_scope_check CHECK (scope IN ('resource', 'tenant'));

-- 2. Space creation is now the tenant#space_creator FGA relation. On an existing deployment run
-- infra/openfga/migrate-space-creator.ts first: it turns this column into tuples before the drop.
ALTER TABLE tenant_settings DROP COLUMN IF EXISTS space_creation_policy;
