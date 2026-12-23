-- Migration 108: password reset tokens. 256-bit random, plaintext only in the emailed link,
-- SHA-256 at rest, short-lived, single use. `used_at` is kept (not deleted) as a record that a
-- reset happened. One row per request; rate limiting stops floods.
CREATE TABLE password_resets (
  id          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  member_sub  TEXT NOT NULL,
  token_hash  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  PRIMARY KEY (id),
  UNIQUE (token_hash),
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE
);

CREATE INDEX password_resets_member_idx ON password_resets (tenant_id, member_sub);

ALTER TABLE password_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE password_resets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON password_resets
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE password_resets TO app;
