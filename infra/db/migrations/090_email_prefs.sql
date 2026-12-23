-- Per-member email preferences. Mention mail is on by default and the digest is opt-in.
-- notifications_enabled=false silences both.
ALTER TABLE members ADD COLUMN IF NOT EXISTS email_immediate BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE members ADD COLUMN IF NOT EXISTS email_digest    BOOLEAN NOT NULL DEFAULT false;
