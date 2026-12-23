-- Migration 128: which OpenFGA store this deployment is bound to. Deployment-global, so no RLS
-- (resolution runs before any tenant context). Written on first bind, updated by test-stack
-- reset, deleted by the forget command. The CHECK allows only one row.
CREATE TABLE IF NOT EXISTS openfga_store_binding (
  id       TEXT PRIMARY KEY DEFAULT 'singleton' CHECK (id = 'singleton'),
  store_id TEXT NOT NULL,
  bound_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE openfga_store_binding TO app;
