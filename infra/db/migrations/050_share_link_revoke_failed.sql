-- Marks share links whose FGA tuple deletion failed during revocation, so a sweep can retry them.
-- revoked_at alone cannot tell such a link from a live direct link on a private page, which is
-- normal. Cleared once a retry succeeds.
ALTER TABLE share_links ADD COLUMN revoke_failed_at TIMESTAMPTZ;

-- Indexes only the few rows awaiting retry.
CREATE INDEX share_links_revoke_failed_idx ON share_links (tenant_id)
  WHERE revoke_failed_at IS NOT NULL AND revoked_at IS NULL;
