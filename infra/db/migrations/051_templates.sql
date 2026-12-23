-- Page templates: a snapshot of published Markdown that does not change when the source page is
-- edited or deleted. Access is decided by FGA, not by these columns.
-- The namespace promotion driver finds tenant tables by their tenant_isolation policy, so keep
-- that policy name and the ENABLE, FORCE, GRANT shape.
CREATE TABLE templates (
  id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id),          -- tenant isolation
  name           TEXT NOT NULL,                                  -- display name, also the new page's title
  body_md        TEXT NOT NULL,                                  -- snapshot of the source page's published_md
  source_page_id TEXT,                                           -- provenance only, no FK
  scope          TEXT NOT NULL CHECK (scope IN ('personal', 'space', 'tenant')), -- audience, enforced by FGA
  space_id       TEXT,                                           -- for scope='space'; the template survives space deletion
  created_by     TEXT NOT NULL,                                  -- creator's sub, the FGA owner
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The template list reads by scope and recency.
CREATE INDEX templates_tenant_scope ON templates (tenant_id, scope, created_at DESC);

ALTER TABLE templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE templates FORCE ROW LEVEL SECURITY;
-- USING also applies as WITH CHECK, so cross-tenant inserts are rejected.
CREATE POLICY tenant_isolation ON templates
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE templates TO app;
