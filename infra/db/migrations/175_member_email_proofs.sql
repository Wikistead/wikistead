-- Migration 175: mailed one-time links as proof of identity for members with no password, TOTP or
-- passkey. 256-bit, SHA-256 at rest, short-lived, single use. Spending matches tenant, member
-- (the session's subject) and purpose.
CREATE TABLE IF NOT EXISTS member_email_proofs (
  id          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  member_sub  TEXT NOT NULL,
  purpose     TEXT NOT NULL CHECK (purpose IN ('account_deletion', 'data_export')),
  token_hash  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  PRIMARY KEY (id),
  UNIQUE (token_hash),
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS member_email_proofs_member_idx ON member_email_proofs (tenant_id, member_sub, purpose);

ALTER TABLE member_email_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_email_proofs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_email_proofs;
CREATE POLICY tenant_isolation ON member_email_proofs
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_email_proofs TO app;
