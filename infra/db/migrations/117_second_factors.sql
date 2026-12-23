-- Migration 117: second factors. A person holds several (phone, security key, laptop), so this is
-- not a column on `local_credentials`. `member_factors` holds what is common to every kind; each
-- kind has its own detail table. No `wlocal_` CHECK: whether federated members may enrol is
-- decided at enrolment, not by the schema.
CREATE TABLE IF NOT EXISTS member_factors (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  member_sub   TEXT NOT NULL,
  -- A CHECK rather than an enum type, so adding a kind does not lock the table.
  kind         TEXT NOT NULL CHECK (kind IN ('totp', 'passkey')),
  -- The member's own name for it; not unique.
  label        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- NULL until confirmed by presenting a code. An unconfirmed row does not count as a factor.
  confirmed_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  -- Factors cascade with the member, and member removal also deletes them explicitly: a leftover
  -- row would attach to whoever next holds that `sub`.
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE
);

-- "Which confirmed factors does this member have" is the lookup on every sign-in path.
CREATE INDEX IF NOT EXISTS idx_member_factors_confirmed
  ON member_factors (tenant_id, member_sub)
  WHERE confirmed_at IS NOT NULL;

ALTER TABLE member_factors ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_factors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_factors;
CREATE POLICY tenant_isolation ON member_factors
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_factors TO app;

-- The TOTP secret is encrypted (secret-crypto.ts), not hashed, because verification needs it back.
CREATE TABLE IF NOT EXISTS member_totp_secrets (
  factor_id  TEXT PRIMARY KEY REFERENCES member_factors(id) ON DELETE CASCADE,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  secret_enc TEXT NOT NULL,
  -- Last accepted time step, to refuse replay within the ±1 window. NULL = none yet.
  last_counter BIGINT
);

ALTER TABLE member_totp_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_totp_secrets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_totp_secrets;
CREATE POLICY tenant_isolation ON member_totp_secrets
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_totp_secrets TO app;
