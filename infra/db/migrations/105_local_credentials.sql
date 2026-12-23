-- Migration 105: password sign-in for members whose identity this product issues.
-- The hash has its own table so it never rides a `SELECT *` on `members`.
-- `member_sub` is always a `wlocal_` subject, which external IdPs may never assert.
-- Credentials cascade from members, and member removal also deletes them explicitly: a leftover
-- row would block re-inviting the address.
CREATE TABLE local_credentials (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  member_sub    TEXT NOT NULL CHECK (member_sub LIKE 'wlocal\_%'),
  identifier    TEXT NOT NULL,                 -- the invite's email, lowercased
  password_hash TEXT NOT NULL,                 -- scrypt, parameters encoded
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, member_sub),
  UNIQUE (tenant_id, identifier),
  FOREIGN KEY (tenant_id, member_sub) REFERENCES members(tenant_id, sub) ON DELETE CASCADE
);

ALTER TABLE local_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON local_credentials
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE local_credentials TO app;
