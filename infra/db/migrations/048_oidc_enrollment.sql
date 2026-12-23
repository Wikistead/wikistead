-- Who an OIDC login enrols automatically: open, domain, groups or invite_only (the default).
-- An email domain claim is trusted only for domains verified by DNS TXT.

ALTER TABLE tenant_settings ADD COLUMN enroll_policy TEXT NOT NULL DEFAULT 'invite_only';
ALTER TABLE tenant_settings ADD COLUMN enroll_allowed_groups TEXT[] NOT NULL DEFAULT '{}';

-- verified_at is set only by DNS verification. The domain is not globally unique: only its DNS
-- owner can publish the challenge, so another tenant's row never verifies.
CREATE TABLE enroll_domains (
  tenant_id          TEXT NOT NULL REFERENCES tenants(id),
  domain             TEXT NOT NULL,
  verification_token TEXT NOT NULL,                 -- per-domain unguessable challenge token
  verified_at        TIMESTAMPTZ,                   -- NULL = pending; set only by DNS TXT verification
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain)
);

ALTER TABLE enroll_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE enroll_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON enroll_domains
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE enroll_domains TO app;
