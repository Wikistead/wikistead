-- A login connection may withhold MCP from its members. Default true so existing integrations keep
-- working. Only tenant_oidc gets the column: the MCP gate identifies a member's connection by the
-- `wc<conn8>_` subject prefix, which only OIDC connections have, so a SAML switch could not be
-- enforced.
ALTER TABLE tenant_oidc ADD COLUMN IF NOT EXISTS mcp_enabled BOOLEAN NOT NULL DEFAULT true;
