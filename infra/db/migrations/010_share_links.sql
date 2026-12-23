-- Anonymous guest links, one resource per link. The FGA tuple is the authority and revocation
-- deletes it; revoked_at is only a fast first check.
-- The id is the capability in the share URL and the token endpoint is unauthenticated, so it must
-- stay a random UUID, never sequential.
CREATE TABLE share_links (
  id            TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  resource_type TEXT NOT NULL,                 -- 'page' (space-scoped links are future)
  resource_id   TEXT NOT NULL,
  capability    TEXT NOT NULL,                 -- 'view' | 'edit'
  expires_at    TIMESTAMPTZ,                   -- NULL = permanent link
  created_by    TEXT NOT NULL,                 -- 'user:<id>' that issued the link
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ,                   -- NULL = active
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id)
);

ALTER TABLE share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE share_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON share_links
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE share_links TO app;

CREATE INDEX share_links_resource_idx ON share_links (tenant_id, resource_type, resource_id);
