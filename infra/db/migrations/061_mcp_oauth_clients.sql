-- OAuth 2.1 dynamic client registration (RFC 7591) for the MCP authorization server.
-- A client is bound to the tenant it registered with. Public PKCE clients only, so no secret.
-- The authorize endpoint matches redirect_uri exactly against redirect_uris.

CREATE TABLE mcp_oauth_clients (
  id                         TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id                  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_id                  TEXT NOT NULL, -- random public client_id
  redirect_uris              TEXT[] NOT NULL, -- exact-match allowlist, at least one
  client_name                TEXT,          -- optional display label
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none', -- always 'none' (PKCE)
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, client_id)
);
-- Lookup used by the authorize and token endpoints.
CREATE INDEX mcp_oauth_clients_client_idx ON mcp_oauth_clients (tenant_id, client_id);

ALTER TABLE mcp_oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_oauth_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mcp_oauth_clients
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE mcp_oauth_clients TO app;
