-- Migration 157: first-run setup state, one global row (no RLS).
-- token: the setup token while setup is open, stored unhashed so every boot can print the same one
-- (anyone who can read the table could create an admin anyway).
-- completed_at: set once, clearing the token; setup then returns 404 forever.
-- tenant_slug: the workspace setup created; deliberately not a tenant_id column.
CREATE TABLE IF NOT EXISTS instance_setup (
  id            BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  token         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at  TIMESTAMPTZ,
  tenant_slug   TEXT,
  CHECK (completed_at IS NULL OR token IS NULL)
);

GRANT SELECT, INSERT, UPDATE ON TABLE instance_setup TO app;
