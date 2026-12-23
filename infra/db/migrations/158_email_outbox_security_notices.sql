-- Migration 158: two email_outbox columns for security notices.
-- to_address: "email changed" must go to the old address, which the member row no longer holds.
-- Only that class may set it, and the drain deletes such rows after 24 hours.
-- device_label: the coarse browser label from auth/user-agent.ts, never the raw User-Agent.
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS to_address TEXT;
ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_to_address_class_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_to_address_class_check CHECK (to_address IS NULL OR class = 'email_changed');

ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS device_label TEXT;
ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_device_label_len_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_device_label_len_check CHECK (device_label IS NULL OR char_length(device_label) <= 64);
