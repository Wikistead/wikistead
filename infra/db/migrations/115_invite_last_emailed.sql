-- When a pending invite was last emailed, so an admin can see who has not received a link yet.
-- NULL means it was never sent.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS last_emailed_at TIMESTAMPTZ;
