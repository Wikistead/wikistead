-- API keys. Only sha256(key) is stored. Soft delete: every lookup must filter on
-- revoked_at IS NULL. Key format: kb_{8-char prefix}_{32-char secret}.
CREATE TABLE IF NOT EXISTS api_keys (
  id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id),
  owner_user_id  TEXT NOT NULL,     -- raw OIDC sub; FGA principal = user:{owner_user_id}
  name           TEXT NOT NULL,
  key_prefix     TEXT NOT NULL,     -- 'kb_' + 8 chars, used to locate the row quickly
  key_hash       TEXT NOT NULL,     -- hex(sha256(plaintext_key)); never plaintext
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at   TIMESTAMPTZ,       -- updated async (non-blocking) on each successful auth
  revoked_at     TIMESTAMPTZ        -- NULL = active; set to now() to revoke (soft-delete)
);

-- Only active keys are indexed, matching the lookup.
CREATE INDEX idx_api_keys_lookup
  ON api_keys (key_prefix)
  WHERE revoked_at IS NULL;

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE api_keys TO app;
