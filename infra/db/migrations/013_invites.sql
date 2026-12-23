-- Tenant invites. Accepting one grants membership and takes a seat.
-- Tokens are short-lived, single-use, tenant and role bound, and revocable. Only their SHA-256
-- hash is stored. The invite is not bound to the email: whoever holds the link can accept it, and
-- admins can see who did and remove them.
CREATE TABLE invites (
  id            TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  token_hash    TEXT NOT NULL,                       -- SHA-256 hex of the plaintext token
  email         TEXT,                                -- intended recipient (send target + display)
  role          TEXT NOT NULL DEFAULT 'member',      -- 'admin' | 'member'
  invited_by    TEXT NOT NULL,                       -- sub of the admin who created it
  status        TEXT NOT NULL DEFAULT 'pending',     -- 'pending' | 'accepted' | 'revoked'
  accepted_sub  TEXT,                                -- IdP subject that accepted (admin-visible)
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at   TIMESTAMPTZ,
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),                            -- composite FK target
  UNIQUE (token_hash),                               -- global natural key for accept lookup
  CONSTRAINT invites_role_chk   CHECK (role   IN ('admin', 'member')),
  CONSTRAINT invites_status_chk CHECK (status IN ('pending', 'accepted', 'revoked'))
);

-- Listing and seat counting filter by (tenant, status).
CREATE INDEX invites_tenant_status_idx ON invites (tenant_id, status);

ALTER TABLE invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invites
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invites TO app;
