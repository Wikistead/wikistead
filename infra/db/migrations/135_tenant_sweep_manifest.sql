-- Migration 135: manifest and progress for tenant removal and reset. Object ids and storage keys
-- are captured before the database sweep, which deletes the only record of them. Progress lets an
-- interrupted run resume.
-- Operator-only: forced RLS with no policy and no grants to `app`. No FK to `tenants`, and the
-- sweep excludes these tables so it does not delete its own state.
CREATE TABLE tenant_sweep_manifests (
  id                   TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id            TEXT NOT NULL,
  operation            TEXT NOT NULL CHECK (operation IN ('reset', 'remove')),
  -- Spaces that a reset keeps; empty for 'remove'.
  keep_space_ids       TEXT[] NOT NULL DEFAULT '{}',
  -- FGA objects to check, collected before deletion (group ids cannot be recomputed later).
  fga_object_ids       TEXT[] NOT NULL,
  -- Storage keys from every key-bearing column.
  storage_keys         TEXT[] NOT NULL,
  -- Page ids to remove from the search index.
  search_document_ids  TEXT[] NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tenant_sweep_progress (
  manifest_id     TEXT PRIMARY KEY REFERENCES tenant_sweep_manifests(id),
  database_done   BOOLEAN NOT NULL DEFAULT false,
  fga_done        BOOLEAN NOT NULL DEFAULT false,
  search_done     BOOLEAN NOT NULL DEFAULT false,
  storage_done    BOOLEAN NOT NULL DEFAULT false,
  sessions_done   BOOLEAN NOT NULL DEFAULT false,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE tenant_sweep_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sweep_manifests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE tenant_sweep_manifests FROM app;

ALTER TABLE tenant_sweep_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sweep_progress FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE tenant_sweep_progress FROM app;
