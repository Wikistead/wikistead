-- Spaces and pages (RLS as in 001_tenants.sql).
-- Postgres foreign key checks bypass RLS, so pages uses a composite (tenant_id, space_id) key
-- to block cross-tenant references.

-- spaces

CREATE TABLE spaces (
  id         TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id)          -- composite FK target for pages
);

ALTER TABLE spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE spaces FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON spaces
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE spaces TO app;

-- pages

CREATE TABLE pages (
  id         TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  space_id   TEXT NOT NULL,
  -- The parent_id foreign key is added in 011.
  parent_id  TEXT,
  title      TEXT NOT NULL DEFAULT '',
  -- Page content is not stored here: the Yjs document is the source of truth.
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),         -- composite FK target for parent_id
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
    ON DELETE CASCADE
);

ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE pages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pages
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE pages TO app;
