-- Migration 215: indexes for the per-request MCP connection liveness check.
--
-- Every /mcp request checks that the token's refresh family is still live, so disconnecting an app takes
-- effect immediately. Families grow one row per refresh and are not pruned, so this must not scan them.
-- Two partial indexes, matching `liveFamily` in auth/mcp-oauth-refresh.ts:
--   head     the family's one row that is neither rotated nor revoked.
--   revoked  any revoked row in the family (a revoke racing a rotation can miss the new row).

CREATE INDEX mcp_oauth_refresh_tokens_head_idx ON mcp_oauth_refresh_tokens (tenant_id, family_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX mcp_oauth_refresh_tokens_revoked_idx ON mcp_oauth_refresh_tokens (tenant_id, family_id)
  WHERE revoked_at IS NOT NULL;
