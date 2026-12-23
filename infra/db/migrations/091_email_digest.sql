-- emailed_at marks notifications a digest has handled, including ones suppressed for lack of
-- access; items not ready stay unmarked for the next run. email_digest_last_at limits each member
-- to one digest a day even if runs overlap.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS emailed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS notifications_unemailed_idx ON notifications (tenant_id, member_sub) WHERE emailed_at IS NULL;
ALTER TABLE members ADD COLUMN IF NOT EXISTS email_digest_last_at TIMESTAMPTZ;
