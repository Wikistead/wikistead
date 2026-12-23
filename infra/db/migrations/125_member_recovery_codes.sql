-- Migration 125: second-factor recovery codes, so a member who loses their authenticator can get
-- back in without help. A code is 80 bits, so unsalted SHA-256 is safe and verification is one
-- indexed lookup rather than a KDF per stored code.
CREATE TABLE member_recovery_codes (
  id          TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub  TEXT NOT NULL, -- OIDC sub
  code_hash   BYTEA NOT NULL,
  used_at     TIMESTAMPTZ,   -- set on the code that was spent
  revoked_at  TIMESTAMPTZ,   -- whole set: re-mint, a sibling used, or admin reset
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Lookup by (tenant, hash), at constant cost per attempt. Scoped by tenant so a code can never
-- match across workspaces.
CREATE UNIQUE INDEX member_recovery_codes_hash_idx ON member_recovery_codes (tenant_id, code_hash);
-- The member's own view: counts and state, never the codes.
CREATE INDEX member_recovery_codes_member_idx ON member_recovery_codes (tenant_id, member_sub, created_at DESC);

ALTER TABLE member_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_recovery_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON member_recovery_codes
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_recovery_codes TO app;
