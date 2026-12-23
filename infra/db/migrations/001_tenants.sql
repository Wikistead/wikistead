-- Tenants table and RLS setup.
-- Every tenant-scoped table must, in the migration that creates it, enable and force row level
-- security, add the tenant_isolation policy and grant access to the app role. The app role is
-- NOSUPERUSER and NOBYPASSRLS; FORCE also applies the policy to the table owner.

-- current_setting('app.tenant_id', TRUE) returns '' instead of raising when unset.
ALTER DATABASE app SET app.tenant_id = '';

-- PostgreSQL 15+ no longer grants USAGE on the public schema to everyone.
GRANT USAGE ON SCHEMA public TO app;

-- Global tenant registry, without RLS. Only the server reads it, never tenant users.
CREATE TABLE IF NOT EXISTS tenants (
  id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  slug          TEXT NOT NULL UNIQUE,
  custom_domain TEXT UNIQUE,
  isolation     TEXT NOT NULL DEFAULT 'logical'
                  CHECK (isolation IN ('logical', 'namespace')),
  plan          TEXT NOT NULL DEFAULT 'free',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenants TO app;

-- Migration tracker (superuser writes on apply; app can also insert).
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename   TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON TABLE schema_migrations TO app;

-- Dev seed. Does nothing when the slugs already exist.
INSERT INTO tenants (id, slug, plan) VALUES
  ('tenant_dev',  'dev',  'free'),
  ('tenant_acme', 'acme', 'pro')
ON CONFLICT (slug) DO NOTHING;
