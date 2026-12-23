-- Migration 139: MCP OAuth refresh tokens: hashed, rotating, grouped by family.
-- Redeeming sets used_at and inserts a successor. Presenting a used token again revokes the
-- whole family.
-- Retention: a row may be deleted only 90 days after expires_at, or reuse detection breaks.
-- Nothing prunes this table yet.

CREATE TABLE mcp_oauth_refresh_tokens (
  id          TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL, -- hex sha256; never plaintext
  family_id   TEXT NOT NULL, -- shared across rotations
  client_id   TEXT NOT NULL,
  sub         TEXT NOT NULL,
  scopes      TEXT[] NOT NULL,
  groups      TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL, -- sliding, reset on each rotation
  used_at     TIMESTAMPTZ, -- set when rotated away
  revoked_at  TIMESTAMPTZ  -- reuse detected, member removed or suspended
);

-- Serves both redemption and reuse detection, and rejects hash collisions.
CREATE UNIQUE INDEX mcp_oauth_refresh_tokens_hash_idx ON mcp_oauth_refresh_tokens (tenant_id, token_hash);
-- Family-wide revocation.
CREATE INDEX mcp_oauth_refresh_tokens_family_idx ON mcp_oauth_refresh_tokens (tenant_id, family_id);
-- Per-member revocation (removal, suspension).
CREATE INDEX mcp_oauth_refresh_tokens_sub_idx ON mcp_oauth_refresh_tokens (tenant_id, sub) WHERE revoked_at IS NULL;

ALTER TABLE mcp_oauth_refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_oauth_refresh_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mcp_oauth_refresh_tokens
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE mcp_oauth_refresh_tokens TO app;
