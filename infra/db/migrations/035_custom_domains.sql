-- Custom domains. A certificate is issued, and a host resolves to a tenant, only after DNS
-- ownership is verified; issuing for an unverified host would allow impersonation. The global
-- unique constraint stops two tenants from claiming one domain.
CREATE TABLE custom_domains (
  tenant_id          TEXT NOT NULL REFERENCES tenants(id),
  domain             TEXT NOT NULL,
  verification_token TEXT NOT NULL,                 -- per-domain unguessable challenge token
  status             TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'verified'
  verified_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain),
  UNIQUE (domain)                                   -- a domain belongs to at most one tenant
);

ALTER TABLE custom_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_domains
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE custom_domains TO app;
