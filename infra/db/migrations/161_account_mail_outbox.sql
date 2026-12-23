-- Migration 161: outbox for account mail. A platform table (no tenant or RLS), separate from
-- email_outbox, which is tied to tenants and members.
-- `token` is the plaintext link token, kept only until the send and never logged.
CREATE TABLE IF NOT EXISTS account_mail_outbox (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose          TEXT NOT NULL CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock')),
  email            TEXT NOT NULL,
  token            TEXT,
  locale           TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT account_mail_outbox_token_by_purpose CHECK ((purpose = 'signup_existing_account') = (token IS NULL))
);
CREATE INDEX IF NOT EXISTS account_mail_outbox_due_idx ON account_mail_outbox (next_attempt_at);
GRANT SELECT, INSERT, DELETE ON TABLE account_mail_outbox TO app;
GRANT UPDATE (attempts, next_attempt_at, claimed_at) ON TABLE account_mail_outbox TO app;
